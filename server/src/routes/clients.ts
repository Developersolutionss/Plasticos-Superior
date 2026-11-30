import { Router } from "express";
import multer from "multer";
import crypto from "crypto";
import path from "path";
import fs from "fs";
import { z } from "zod";
import { facturaBalance } from "../services/facturaBalance";
import { prisma } from "../prisma";
import { requireAuth, requireRole, ROLES } from "../middleware/auth";
import { boostValue, isHot, nextCycle, nextVisitState, HOT_THRESHOLD } from "../services/frequency";

export const clientsRouter = Router();
clientsRouter.use(requireAuth);

/** Almacén y Gestión de Producción también necesitan leer el listado de
 * clientes (solo lectura) — Almacén para elegir a quién despachar, Gestión
 * para elegir el destino de una OP (¿estantería o un cliente puntual?, ver
 * POST /production-orders y PATCH /production-orders/:id) — por eso este
 * GET va ANTES del guard general de Ventas de acá abajo, con su propio
 * permiso ampliado. El resto del CRM (contactos, direcciones, cotizaciones,
 * cualquier mutación) sigue siendo dominio exclusivo de Ventas/Pedidos. */
clientsRouter.get("/", requireRole(...ROLES.VENTAS, ...ROLES.ALMACEN, ...ROLES.PRODUCCION_GESTION), async (req, res) => {
  const clients = await prisma.client.findMany({ where: { active: true }, orderBy: { name: "asc" } });
  // El límite de crédito es de Ventas: Almacén y Producción no lo ven (revisión 2026-11-30).
  if (!(ROLES.VENTAS as string[]).includes(req.user!.role)) {
    return res.json(clients.map(({ creditLimit: _c, ...rest }) => rest));
  }
  res.json(clients);
});

/** CRM (clientes, contactos, direcciones, cotizaciones) es dominio de Ventas/Pedidos. */
const requireVentas = requireRole(...ROLES.VENTAS);
clientsRouter.use(requireVentas);

const CLIENTS_UPLOADS_DIR = path.join(__dirname, "..", "..", "uploads", "clients");
fs.mkdirSync(CLIENTS_UPLOADS_DIR, { recursive: true });

const AVATAR_EXT: Record<string, string> = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp" };

/** Avatares de clientes: disco + servir estático (ver index.ts → /api/uploads/clients). */
const avatarUpload = multer({
  storage: multer.diskStorage({
    destination: CLIENTS_UPLOADS_DIR,
    filename: (_req, file, cb) => {
      // La extensión sale del tipo permitido, no del nombre que manda el
      // navegador: así nunca se guarda un .html/.svg como "foto".
      const ext = AVATAR_EXT[file.mimetype] ?? ".img";
      cb(null, `${crypto.randomUUID()}${ext}`);
    },
  }),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = ["image/jpeg", "image/png", "image/webp"];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error("Solo se permiten imágenes JPG, PNG o WEBP"));
  },
});

const createClientSchema = z.object({
  name: z.string().min(1),
  contactInfo: z.record(z.string(), z.any()).optional(),
  creditLimit: z.number().min(0).optional(),
});

clientsRouter.post("/", requireVentas, async (req, res) => {
  const parsed = createClientSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  // No hay unique constraint en el nombre a nivel de DB (a propósito: ya
  // existían nombres duplicados en datos históricos y forzar una migración
  // con un `@unique` los hubiera roto) — este chequeo evita que un vendedor
  // cree sin querer un cliente duplicado por no buscarlo primero.
  const duplicate = await prisma.client.findFirst({
    where: { active: true, name: { equals: parsed.data.name, mode: "insensitive" } },
    select: { id: true },
  });
  if (duplicate) {
    return res.status(400).json({ error: `Ya existe un cliente activo con el nombre "${parsed.data.name}" — buscalo antes de crear uno nuevo` });
  }

  // Un cliente nuevo nace arriba del ranking "Frecuentes": arranca en el
  // máximo actual + 1 y ya cuenta como "hot" para esta semana.
  const client = await prisma.$transaction(async (tx) => {
    const { _max } = await tx.client.aggregate({ _max: { viewCount: true } });
    return tx.client.create({
      data: {
        ...parsed.data,
        viewCount: boostValue(_max.viewCount),
        cycleInteractions: HOT_THRESHOLD,
      },
    });
  });
  res.status(201).json(client);
});

const updateClientSchema = z.object({
  name: z.string().min(1).optional(),
  contactInfo: z.record(z.string(), z.any()).optional(),
  creditLimit: z.number().min(0).optional(),
});

/** Edita datos del cliente (nombre, contactInfo, límite de crédito). */
clientsRouter.patch("/:id", requireVentas, async (req, res) => {
  const clientId = Number(req.params.id);
  if (!Number.isInteger(clientId) || clientId <= 0) {
    return res.status(400).json({ error: "ID de cliente inválido" });
  }

  const parsed = updateClientSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  if (Object.keys(parsed.data).length === 0) {
    return res.status(400).json({ error: "No se indicó ningún campo para actualizar" });
  }

  const client = await prisma.client.findUnique({ where: { id: clientId } });
  if (!client) return res.status(404).json({ error: "Cliente no encontrado" });

  const updated = await prisma.client.update({ where: { id: clientId }, data: parsed.data });
  res.json(updated);
});

/** Sube (o reemplaza) la foto de perfil del cliente. */
clientsRouter.post(
  "/:id/avatar",
  requireVentas,
  (req, res, next) => {
    avatarUpload.single("avatar")(req, res, (err) => {
      if (err) return res.status(400).json({ error: err.message });
      next();
    });
  },
  async (req, res) => {
    const clientId = Number(req.params.id);
    if (!Number.isInteger(clientId) || clientId <= 0) {
      if (req.file) fs.rmSync(req.file.path, { force: true });
      return res.status(400).json({ error: "ID de cliente inválido" });
    }
    if (!req.file) return res.status(400).json({ error: "No se recibió la imagen" });

    const client = await prisma.client.findUnique({ where: { id: clientId } });
    if (!client) {
      fs.rmSync(req.file.path, { force: true });
      return res.status(404).json({ error: "Cliente no encontrado" });
    }

    const avatarUrl = `/api/uploads/clients/${req.file.filename}`;
    const updated = await prisma.client.update({ where: { id: clientId }, data: { avatarUrl } });

    // Recién después de persistir el cambio se borra el archivo anterior de
    // reemplazar la foto, para no dejar la DB apuntando a un archivo eliminado.
    if (client.avatarUrl) {
      const prevPath = path.join(CLIENTS_UPLOADS_DIR, path.basename(client.avatarUrl));
      fs.rmSync(prevPath, { force: true });
    }

    res.json(updated);
  }
);

/** Registra una "visita" al abrir la ficha del cliente (filtro "Frecuentes"). */
clientsRouter.post("/:id/visit", requireVentas, async (req, res) => {
  const clientId = Number(req.params.id);
  if (!Number.isInteger(clientId) || clientId <= 0) {
    return res.status(400).json({ error: "ID de cliente inválido" });
  }

  const client = await prisma.client.findUnique({ where: { id: clientId } });
  if (!client) return res.status(404).json({ error: "Cliente no encontrado" });

  // Contador vivo: +1 por visita; al cruzar el umbral de interacciones el
  // cliente sube arriba del ranking al instante (máximo actual + 1) pero
  // consume el boost: las interacciones vuelven a 0 y necesita 5 nuevas.
  const hot = isHot(nextCycle(client.cycleInteractions), HOT_THRESHOLD);
  let maxScore = client.viewCount ?? 0;
  if (hot) {
    maxScore = (await prisma.client.aggregate({ _max: { viewCount: true } }))._max.viewCount ?? maxScore;
  }
  const state = nextVisitState(client, maxScore);

  const updated = await prisma.client.update({
    where: { id: clientId },
    data: {
      viewCount: state.viewCount,
      lastViewedAt: new Date(),
      cycleInteractions: state.cycleInteractions,
    },
  });
  res.json({
    viewCount: updated.viewCount,
    lastViewedAt: updated.lastViewedAt,
    cycleInteractions: updated.cycleInteractions,
  });
});

/** Elimina (desactiva) un cliente. Soft delete: el registro se conserva porque
 * tiene facturas, cotizaciones y pedidos relacionados; los listados solo
 * devuelven clientes `active: true`. */
clientsRouter.delete("/:id", requireVentas, async (req, res) => {
  const clientId = Number(req.params.id);
  if (!Number.isInteger(clientId) || clientId <= 0) {
    return res.status(400).json({ error: "ID de cliente inválido" });
  }

  const client = await prisma.client.findUnique({ where: { id: clientId } });
  if (!client) return res.status(404).json({ error: "Cliente no encontrado" });

  // No se puede desactivar un cliente con trabajo abierto: dejaría pedidos
  // o despachos en curso apuntando a un cliente que ya no aparece en
  // ningún listado ni selector (bloquea siempre, mismo criterio que el
  // resto de la auditoría de este módulo).
  const [openPedido, openDispatch] = await Promise.all([
    prisma.pedido.findFirst({
      where: { clientId, status: { in: ["pendiente", "aprobado", "en_produccion"] } },
      select: { id: true, orderNumber: true },
    }),
    prisma.dispatch.findFirst({
      where: { clientId, status: { in: ["pendiente", "en_proceso"] } },
      select: { id: true },
    }),
  ]);
  if (openPedido) {
    return res.status(400).json({ error: `No se puede desactivar: el cliente tiene el pedido ${openPedido.orderNumber} sin cerrar` });
  }
  if (openDispatch) {
    return res.status(400).json({ error: "No se puede desactivar: el cliente tiene un despacho sin cerrar" });
  }

  const updated = await prisma.client.update({ where: { id: clientId }, data: { active: false } });
  res.json(updated);
});

const updateCreditLimitSchema = z.object({
  creditLimit: z.number().min(0),
});

/** Edita el límite de crédito manual del cliente (módulo "Cartera"). */
clientsRouter.patch("/:id/credit-limit", requireVentas, async (req, res) => {
  const clientId = Number(req.params.id);
  if (!Number.isInteger(clientId) || clientId <= 0) {
    return res.status(400).json({ error: "ID de cliente inválido" });
  }
  const parsed = updateCreditLimitSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const client = await prisma.client.findUnique({ where: { id: clientId } });
  if (!client) return res.status(404).json({ error: "Cliente no encontrado" });

  const updated = await prisma.client.update({
    where: { id: clientId },
    data: { creditLimit: parsed.data.creditLimit },
  });
  res.json(updated);
});

/**
 * Cartera real del cliente: límite de crédito manual + saldo pendiente
 * calculado (facturas no anuladas: total de ítems − pagos recibidos).
 */
clientsRouter.get("/:id/cartera", async (req, res) => {
  const clientId = Number(req.params.id);
  if (!Number.isInteger(clientId) || clientId <= 0) {
    return res.status(400).json({ error: "ID de cliente inválido" });
  }
  const client = await prisma.client.findUnique({ where: { id: clientId } });
  if (!client) return res.status(404).json({ error: "Cliente no encontrado" });

  const facturas = await prisma.factura.findMany({
    where: { clientId, status: { not: "anulada" } },
    include: { items: true, payments: true },
    orderBy: { createdAt: "desc" },
  });

  // Mismo cálculo (en centavos) que facturas, dashboard y Excel.
  const facturasConSaldo = facturas.map((f) => {
    const { total, paid, saldo, pendiente } = facturaBalance(f);
    const vencida = f.dueDate != null && f.dueDate < new Date() && pendiente;
    return { id: f.id, invoiceNumber: f.invoiceNumber, status: f.status, total, paid, saldo, pendiente, dueDate: f.dueDate, vencida };
  });

  const saldoPendiente = Math.round(facturasConSaldo.reduce((sum, f) => sum + (f.pendiente ? f.saldo : 0), 0) * 100) / 100;

  res.json({
    creditLimit: client.creditLimit,
    saldoPendiente,
    facturasPendientes: facturasConSaldo.filter((f) => f.pendiente),
  });
});

/**
 * Productos que más pide el cliente: se cuenta sobre los PEDIDOS (lo que
 * realmente ordenó), tomando de cada uno solo la versión VIGENTE
 * (currentVersion) — versiones viejas quedaron reemplazadas, no reflejan lo
 * que el cliente pidió al final. Se usa tanto en la ficha del cliente
 * (informativo) como en el selector rápido al armar una cotización/pedido
 * nuevo. Orden: primero por en cuántos pedidos distintos apareció el
 * producto (frecuencia), después por la cantidad total pedida — un producto
 * que se repite en muchos pedidos chicos es más "lo que más pide" que uno
 * pedido una sola vez en cantidad grande.
 */
/** Datos del producto en las listas del cliente: con la medida, porque varias
 * bolsas comparten nombre y solo se distinguen por ella. */
const CLIENT_PRODUCT_SELECT = { id: true, sku: true, name: true, unit: true, measure: true, measureUnit: true, calibre: true, color: true } as const;

clientsRouter.get("/:id/top-products", async (req, res) => {
  const clientId = Number(req.params.id);
  if (!Number.isInteger(clientId)) return res.status(400).json({ error: "Id inválido" });

  const client = await prisma.client.findUnique({ where: { id: clientId } });
  if (!client) return res.status(404).json({ error: "Cliente no encontrado" });

  const limitParam = Number(req.query.limit);
  const limit = Number.isInteger(limitParam) && limitParam > 0 ? Math.min(limitParam, 20) : 5;

  const pedidos = await prisma.pedido.findMany({
    where: { clientId },
    select: {
      currentVersion: true,
      versions: {
        select: {
          versionNumber: true,
          items: { select: { productId: true, quantity: true, measure: true, product: { select: CLIENT_PRODUCT_SELECT } } },
        },
      },
    },
  });

  const stats = new Map<
    number,
    {
      product: { id: number; sku: string; name: string; unit: string; measure: string | null; measureUnit: string | null; calibre: string | null; color: string | null };
      measure: string | null;
      frequency: number;
      totalQuantity: number;
    }
  >();
  for (const pedido of pedidos) {
    const vigente = pedido.versions.find((v) => v.versionNumber === pedido.currentVersion);
    if (!vigente) continue;
    for (const item of vigente.items) {
      const prev = stats.get(item.productId);
      stats.set(item.productId, {
        product: item.product,
        measure: prev?.measure ?? item.measure ?? null,
        frequency: (prev?.frequency ?? 0) + 1,
        totalQuantity: (prev?.totalQuantity ?? 0) + Number(item.quantity),
      });
    }
  }

  const topProducts = [...stats.values()]
    .sort((a, b) => b.frequency - a.frequency || b.totalQuantity - a.totalQuantity)
    .slice(0, limit);

  res.json(topProducts);
});

/** Productos que un cliente pide, cargados a mano -- aparte de los que salen
 * solos en GET /:id/top-products (calculados del historial real de
 * pedidos). Útil para un cliente nuevo sin pedidos todavía, o para dejar
 * registrado lo que pedía antes de este sistema. */
clientsRouter.get("/:id/manual-products", async (req, res) => {
  const clientId = Number(req.params.id);
  if (!Number.isInteger(clientId)) return res.status(400).json({ error: "Id inválido" });

  const client = await prisma.client.findUnique({ where: { id: clientId } });
  if (!client) return res.status(404).json({ error: "Cliente no encontrado" });

  const manualProducts = await prisma.clientManualProduct.findMany({
    where: { clientId },
    include: { product: { select: CLIENT_PRODUCT_SELECT }, createdBy: { select: { name: true } } },
    orderBy: { createdAt: "desc" },
  });
  res.json(manualProducts);
});

const manualProductSchema = z.object({
  productId: z.number().int(),
  quantity: z.number().min(0).optional(),
  notes: z.string().optional(),
});

/** Cargar el mismo producto dos veces para el mismo cliente actualiza la
 * fila existente (cantidad/notas) en vez de duplicarla -- ver el
 * @@unique([clientId, productId]) del modelo. */
clientsRouter.post("/:id/manual-products", async (req, res) => {
  const clientId = Number(req.params.id);
  if (!Number.isInteger(clientId)) return res.status(400).json({ error: "Id inválido" });

  const parsed = manualProductSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const client = await prisma.client.findUnique({ where: { id: clientId } });
  if (!client) return res.status(404).json({ error: "Cliente no encontrado" });

  const product = await prisma.product.findUnique({ where: { id: parsed.data.productId } });
  if (!product) return res.status(404).json({ error: "Producto no encontrado" });

  const manualProduct = await prisma.clientManualProduct.upsert({
    where: { clientId_productId: { clientId, productId: parsed.data.productId } },
    create: {
      clientId,
      productId: parsed.data.productId,
      quantity: parsed.data.quantity,
      notes: parsed.data.notes,
      createdById: req.user!.userId,
    },
    update: {
      quantity: parsed.data.quantity,
      notes: parsed.data.notes,
      createdById: req.user!.userId,
    },
    include: { product: { select: CLIENT_PRODUCT_SELECT }, createdBy: { select: { name: true } } },
  });
  res.status(201).json(manualProduct);
});

clientsRouter.delete("/:id/manual-products/:manualProductId", async (req, res) => {
  const clientId = Number(req.params.id);
  const manualProductId = Number(req.params.manualProductId);
  if (!Number.isInteger(clientId) || !Number.isInteger(manualProductId)) {
    return res.status(400).json({ error: "Id inválido" });
  }

  const manualProduct = await prisma.clientManualProduct.findUnique({ where: { id: manualProductId } });
  if (!manualProduct || manualProduct.clientId !== clientId) {
    return res.status(404).json({ error: "Producto cargado a mano no encontrado" });
  }

  await prisma.clientManualProduct.delete({ where: { id: manualProductId } });
  res.status(204).end();
});

/** Lista global de contactos de todos los clientes (pantalla CRM "Contactos"),
 * con datos de la empresa relacionada para mostrar su avatar y nombre. */
clientsRouter.get("/contacts", async (_req, res) => {
  const contacts = await prisma.clientContact.findMany({
    where: { client: { active: true } },
    include: {
      client: { select: { id: true, name: true, avatarUrl: true, viewCount: true, lastViewedAt: true } },
    },
    orderBy: [{ client: { name: "asc" } }, { isPrimary: "desc" }, { name: "asc" }],
  });
  res.json(contacts);
});

/** Registra una "visita" al abrir la ficha de un contacto (frecuencia PROPIA
 * del contacto, el mismo motor que clientes: umbral → boost + consumir). */
clientsRouter.post("/contacts/:contactId/visit", requireVentas, async (req, res) => {
  const contactId = Number(req.params.contactId);
  if (!Number.isInteger(contactId) || contactId <= 0) {
    return res.status(400).json({ error: "ID de contacto inválido" });
  }

  const contact = await prisma.clientContact.findUnique({ where: { id: contactId } });
  if (!contact) return res.status(404).json({ error: "Contacto no encontrado" });

  const hot = isHot(nextCycle(contact.cycleInteractions), HOT_THRESHOLD);
  let maxScore = contact.viewCount ?? 0;
  if (hot) {
    maxScore = (await prisma.clientContact.aggregate({ _max: { viewCount: true } }))._max.viewCount ?? maxScore;
  }
  const state = nextVisitState(contact, maxScore);

  const updated = await prisma.clientContact.update({
    where: { id: contactId },
    data: {
      viewCount: state.viewCount,
      lastViewedAt: new Date(),
      cycleInteractions: state.cycleInteractions,
    },
  });
  res.json({
    viewCount: updated.viewCount,
    lastViewedAt: updated.lastViewedAt,
    cycleInteractions: updated.cycleInteractions,
  });
});

/** Lista los contactos de un cliente. */
clientsRouter.get("/:id/contacts", async (req, res) => {
  const clientId = Number(req.params.id);
  if (!Number.isInteger(clientId) || clientId <= 0) {
    return res.status(400).json({ error: "ID de cliente inválido" });
  }

  const client = await prisma.client.findUnique({ where: { id: clientId } });
  if (!client) return res.status(404).json({ error: "Cliente no encontrado" });

  const contacts = await prisma.clientContact.findMany({
    where: { clientId },
    orderBy: [{ isPrimary: "desc" }, { name: "asc" }],
  });

  res.json(contacts);
});

const createContactSchema = z.object({
  name: z.string().min(1),
  // Acepta `null` además de `undefined`: el mismo <ContactoForm> se usa para
  // crear y editar, y al editar manda `null` explícito para poder borrar un
  // campo (ver updateContactSchema) -- acá un `null` simplemente significa
  // "no cargar este campo todavía".
  position: z.string().nullable().optional(),
  phone: z.string().nullable().optional(),
  email: z.email().nullable().optional(),
  isPrimary: z.boolean().optional().default(false),
});

/** Crea un contacto. Si isPrimary:true, desmarca los demás del cliente. */
clientsRouter.post("/:id/contacts", requireVentas, async (req, res) => {
  const clientId = Number(req.params.id);
  if (!Number.isInteger(clientId) || clientId <= 0) {
    return res.status(400).json({ error: "ID de cliente inválido" });
  }

  const parsed = createContactSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const client = await prisma.client.findUnique({ where: { id: clientId } });
  if (!client) return res.status(404).json({ error: "Cliente no encontrado" });

  const contact = await prisma.$transaction(async (tx) => {
    if (parsed.data.isPrimary) {
      await tx.clientContact.updateMany({
        where: { clientId, isPrimary: true },
        data: { isPrimary: false },
      });
    }

    // Un contacto nuevo nace arriba de su ranking "Frecuentes" (frecuencia
    // propia, independiente del cliente): arranca en el máximo actual + 1 y ya
    // cuenta como "hot" para esta semana.
    const { _max } = await tx.clientContact.aggregate({ _max: { viewCount: true } });

    return tx.clientContact.create({
      data: {
        clientId,
        name: parsed.data.name,
        position: parsed.data.position,
        phone: parsed.data.phone,
        email: parsed.data.email,
        isPrimary: parsed.data.isPrimary,
        viewCount: boostValue(_max.viewCount),
        cycleInteractions: HOT_THRESHOLD,
      },
    });
  });

  res.status(201).json(contact);
});

// Edición parcial: a diferencia de crear, acá `name` es opcional (no hace
// falta reenviar todo el contacto para cambiar un solo campo) y
// `phone`/`email` aceptan `null` explícito -- si no, no había forma de
// BORRAR un teléfono o email ya cargado, solo de reemplazarlo por otro
// (el frontend nunca podía mandar `undefined` para "borrar este campo").
const updateContactSchema = z.object({
  name: z.string().min(1).optional(),
  position: z.string().nullable().optional(),
  phone: z.string().nullable().optional(),
  email: z.email().nullable().optional(),
  isPrimary: z.boolean().optional(),
});

/** Edita un contacto. Si isPrimary:true, desmarca los demás del cliente. */
clientsRouter.patch("/:id/contacts/:contactId", requireVentas, async (req, res) => {
  const clientId = Number(req.params.id);
  const contactId = Number(req.params.contactId);
  if (!Number.isInteger(clientId) || clientId <= 0 || !Number.isInteger(contactId) || contactId <= 0) {
    return res.status(400).json({ error: "IDs inválidos" });
  }

  const parsed = updateContactSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const contact = await prisma.clientContact.findFirst({ where: { id: contactId, clientId } });
  if (!contact) return res.status(404).json({ error: "Contacto no encontrado" });

  const updated = await prisma.$transaction(async (tx) => {
    if (parsed.data.isPrimary) {
      await tx.clientContact.updateMany({
        where: { clientId, id: { not: contactId }, isPrimary: true },
        data: { isPrimary: false },
      });
    }
    return tx.clientContact.update({
      where: { id: contactId },
      data: {
        name: parsed.data.name,
        position: parsed.data.position,
        phone: parsed.data.phone,
        email: parsed.data.email,
        isPrimary: parsed.data.isPrimary,
      },
    });
  });

  res.json(updated);
});

/** Borra un contacto. Si era el principal, asigna el siguiente más reciente. */
clientsRouter.delete("/:id/contacts/:contactId", requireVentas, async (req, res) => {
  const clientId = Number(req.params.id);
  const contactId = Number(req.params.contactId);
  if (!Number.isInteger(clientId) || clientId <= 0 || !Number.isInteger(contactId) || contactId <= 0) {
    return res.status(400).json({ error: "IDs inválidos" });
  }

  const contact = await prisma.clientContact.findFirst({ where: { id: contactId, clientId } });
  if (!contact) return res.status(404).json({ error: "Contacto no encontrado" });

  await prisma.$transaction(async (tx) => {
    if (contact.isPrimary) {
      const nextPrimary = await tx.clientContact.findFirst({
        where: { clientId, id: { not: contactId } },
        orderBy: { createdAt: "desc" },
      });
      if (nextPrimary) {
        await tx.clientContact.update({
          where: { id: nextPrimary.id },
          data: { isPrimary: true },
        });
      }
    }

    await tx.clientContact.delete({ where: { id: contactId } });
  });

  res.json({ ok: true });
});

/* ── Direcciones de entrega ────────────────────────────────────────── */

clientsRouter.get("/:id/addresses", async (req, res) => {
  const clientId = Number(req.params.id);
  if (!Number.isInteger(clientId) || clientId <= 0) {
    return res.status(400).json({ error: "ID de cliente inválido" });
  }
  const addresses = await prisma.clientAddress.findMany({
    where: { clientId },
    orderBy: [{ isPrimary: "desc" }, { label: "asc" }],
  });
  res.json(addresses);
});

const createAddressSchema = z.object({
  label: z.string().min(1),
  addressLine: z.string().min(1),
  city: z.string().optional(),
  region: z.string().optional(),
  postalCode: z.string().optional(),
  isPrimary: z.boolean().optional().default(false),
  notes: z.string().optional(),
});

clientsRouter.post("/:id/addresses", requireVentas, async (req, res) => {
  const clientId = Number(req.params.id);
  if (!Number.isInteger(clientId) || clientId <= 0) {
    return res.status(400).json({ error: "ID de cliente inválido" });
  }
  const parsed = createAddressSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const client = await prisma.client.findUnique({ where: { id: clientId } });
  if (!client) return res.status(404).json({ error: "Cliente no encontrado" });

  const address = await prisma.$transaction(async (tx) => {
    if (parsed.data.isPrimary) {
      await tx.clientAddress.updateMany({ where: { clientId, isPrimary: true }, data: { isPrimary: false } });
    }
    return tx.clientAddress.create({ data: { clientId, ...parsed.data } });
  });

  res.status(201).json(address);
});

clientsRouter.delete("/:id/addresses/:addressId", requireVentas, async (req, res) => {
  const clientId = Number(req.params.id);
  const addressId = Number(req.params.addressId);
  if (!Number.isInteger(clientId) || !Number.isInteger(addressId)) {
    return res.status(400).json({ error: "IDs inválidos" });
  }

  const address = await prisma.clientAddress.findFirst({ where: { id: addressId, clientId } });
  if (!address) return res.status(404).json({ error: "Dirección no encontrada" });

  await prisma.clientAddress.delete({ where: { id: addressId } });
  res.json({ ok: true });
});

/* ── Historial de interacciones ────────────────────────────────────── */

clientsRouter.get("/:id/interactions", async (req, res) => {
  const clientId = Number(req.params.id);
  if (!Number.isInteger(clientId) || clientId <= 0) {
    return res.status(400).json({ error: "ID de cliente inválido" });
  }
  const interactions = await prisma.clientInteraction.findMany({
    where: { clientId },
    orderBy: { createdAt: "desc" },
  });
  res.json(interactions);
});

const createInteractionSchema = z.object({
  type: z.enum(["llamada", "email", "reunion", "nota"]),
  description: z.string().min(1),
});

clientsRouter.post("/:id/interactions", requireVentas, async (req, res) => {
  const clientId = Number(req.params.id);
  if (!Number.isInteger(clientId) || clientId <= 0) {
    return res.status(400).json({ error: "ID de cliente inválido" });
  }
  const parsed = createInteractionSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const client = await prisma.client.findUnique({ where: { id: clientId } });
  if (!client) return res.status(404).json({ error: "Cliente no encontrado" });

  const interaction = await prisma.clientInteraction.create({
    data: { clientId, type: parsed.data.type, description: parsed.data.description, createdById: req.user!.userId },
  });
  res.status(201).json(interaction);
});