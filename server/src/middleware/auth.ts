import { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import type { UserRole } from "../generated/prisma/client";
import { auditContext } from "../services/auditContext";
import { prisma } from "../prisma";

export interface AuthPayload {
  userId: number;
  role: UserRole;
  name: string;
  /** Versión de sesión del usuario al emitir el token (ver tokenVersion en el schema). */
  tv?: number;
}

/**
 * Estado actual de cada usuario (activo, rol, versión de sesión), con un
 * caché corto para no consultar la base en cada pedido. Así un usuario
 * desactivado, con el rol cambiado o con la clave reseteada pierde el acceso
 * en segundos, no a las 12 h cuando vence su token (revisión 2026-11-30).
 */
const USER_CACHE_MS = 30_000;
const userCache = new Map<number, { active: boolean; role: UserRole; name: string; tokenVersion: number; at: number }>();

/** Olvida el estado guardado de un usuario (llamar al cambiarlo). */
export function invalidateUserAuthCache(userId: number) {
  userCache.delete(userId);
}

async function currentUser(userId: number) {
  const hit = userCache.get(userId);
  if (hit && Date.now() - hit.at < USER_CACHE_MS) return hit;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { active: true, role: true, name: true, tokenVersion: true } });
  if (!user) {
    userCache.delete(userId);
    return null;
  }
  const entry = { ...user, at: Date.now() };
  userCache.set(userId, entry);
  return entry;
}

export function verifySessionToken(token: string): AuthPayload {
  return jwt.verify(token, process.env.JWT_SECRET as string, { algorithms: ["HS256"] }) as AuthPayload;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthPayload;
    }
  }
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Token no provisto" });
  }
  const token = header.slice("Bearer ".length);
  let payload: AuthPayload;
  try {
    payload = verifySessionToken(token);
  } catch {
    return res.status(401).json({ error: "Token inválido o expirado" });
  }
  const user = await currentUser(payload.userId);
  if (!user || !user.active || (payload.tv ?? 0) !== user.tokenVersion) {
    return res.status(401).json({ error: "Tu sesión ya no es válida: volvé a iniciar sesión" });
  }
  // Rol y nombre actuales (no los del token, que pueden tener hasta 12 h).
  payload = { ...payload, role: user.role, name: user.name };
  {
    req.user = payload;
    // La extensión de Prisma (auditExtension.ts) no tiene acceso a `req`,
    // así que quién/desde-dónde se propaga acá via AsyncLocalStorage para
    // toda la cadena async que sigue.
    auditContext.run(
      { userId: payload.userId, ipAddress: req.ip, userAgent: req.headers["user-agent"] },
      next
    );
  }
}

export function requireRole(...roles: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: "No tienes permiso para esta acción" });
    }
    next();
  };
}

/**
 * Grupos de roles reutilizables por los distintos módulos, para no repetir
 * la misma lista larga en cada ruta. super_admin/admin quedan afuera de
 * estos grupos porque routes.ts los agrega aparte (siempre tienen acceso).
 */
export const ROLES = {
  ADMIN: ["super_admin", "admin"] as UserRole[],
  VENTAS: ["super_admin", "admin", "ventas_pedidos"] as UserRole[],
  ALMACEN: ["super_admin", "admin", "almacen_despachos"] as UserRole[],
  PRODUCCION_GESTION: ["super_admin", "admin", "gerente_produccion", "planeacion"] as UserRole[],
  OPERARIOS: [
    "super_admin",
    "admin",
    "gerente_produccion",
    "planeacion",
    "operario_extrusion",
    "operario_impresion",
    "operario_sellado",
    "operario_precorte",
    "operario_embobinado",
  ] as UserRole[],
  CALIDAD: ["super_admin", "admin", "calidad"] as UserRole[],
  AUDITORIA: ["super_admin", "admin", "auditor"] as UserRole[],
  // Cerrar una OP (POST /:id/close) es del operario de esa estación, no de
  // Gestión — a pedido del cliente. Gerente de Producción/Planeación quedan
  // afuera (a diferencia de OPERARIOS de arriba, que sí los incluye para
  // cargar rollos/derivar); el chequeo de a qué estación pertenece cada
  // operario sigue siendo OPERARIO_STATIONS más abajo.
  CIERRE_OP: ["super_admin", "admin", "operario_extrusion", "operario_impresion", "operario_sellado", "operario_precorte", "operario_embobinado"] as UserRole[],
  // Quién puede elegir productos del catálogo (GET /inventory/products,
  // reusado por Cotizaciones/Pedidos/Facturas/OrdenesProduccion para el
  // selector de producto) — antes GET /inventory, /alerts y /products no
  // tenían ningún guard de rol, así que un operario de planta veía el
  // inventario completo con solo estar logueado.
  INVENTARIO: ["super_admin", "admin", "almacen_despachos", "gerente_produccion", "planeacion", "ventas_pedidos"] as UserRole[],
  // Quién ve el stock real (GET /inventory, /alerts — "Existencias" en el
  // menú): a diferencia de INVENTARIO de arriba, Gerente de Producción
  // queda afuera a pedido del cliente — sigue pudiendo elegir productos
  // (INVENTARIO) para armar OPs, pero no ver cuánto stock hay.
  // Gerente de Producción también (2026-10-22): necesita ver cuánto hay de
  // cada producto, los rollos de Extrusión y lo fabricado por cliente.
  EXISTENCIAS: ["super_admin", "admin", "almacen_despachos", "gerente_produccion", "planeacion", "ventas_pedidos"] as UserRole[],
  // Gestión del CATÁLOGO (Productos/Materia prima: crear, editar,
  // desactivar, ver la lista completa) — a diferencia de INVENTARIO de
  // arriba, Gerente de Producción queda afuera a pedido del cliente: sigue
  // pudiendo ELEGIR un producto ya cargado al armar una OP (INVENTARIO),
  // pero no gestionar el catálogo ni ver Materia prima.
  CATALOGO_GESTION: ["super_admin", "admin", "planeacion"] as UserRole[],
  // Ventas necesita poder responderle a un cliente si ya se despachó su
  // pedido sin tener que llamar a Almacén cada vez — solo lectura (ver GET
  // en dispatches.ts): las mutaciones (marcar ítem, cancelar) siguen siendo
  // dominio exclusivo de Almacén.
  DESPACHOS_LECTURA: ["super_admin", "admin", "almacen_despachos", "ventas_pedidos"] as UserRole[],
  // Despacho de rollos entre las bodegas internas de planta (ver
  // routes/rollTransfers.ts): lo registra el operario que entrega o quien
  // se lleva el rollo -- puede ser un operario de cualquier estación o
  // alguien de Almacén, así que se suma almacen_despachos a OPERARIOS.
  DESPACHO_BODEGAS: [
    "super_admin",
    "admin",
    "gerente_produccion",
    "planeacion",
    "operario_extrusion",
    "operario_impresion",
    "operario_sellado",
    "operario_precorte",
    "operario_embobinado",
    "almacen_despachos",
  ] as UserRole[],
};

/**
 * Estaciones de planta que le corresponden a cada rol de operario (para
 * /production-orders/:id/rolls y /close) — Sellado y Precorte son roles
 * separados (antes un solo "operario_sellado_precorte" cubría ambas
 * estaciones; el cliente pidió separarlos en dos roles reales).
 */
export const OPERARIO_STATIONS: Partial<Record<UserRole, string[]>> = {
  operario_extrusion: ["extrusion"],
  operario_impresion: ["impresion"],
  operario_sellado: ["sellado"],
  operario_precorte: ["precorte"],
  operario_embobinado: ["embobinado"],
};
