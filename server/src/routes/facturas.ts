import { Router } from "express";
import { z } from "zod";
import { prisma } from "../prisma";
import { requireAuth, requireRole, ROLES } from "../middleware/auth";
import { withSequentialNumberRetry } from "../services/sequentialNumber";
import type { TxClient } from "../services/stockService";
import { buildDocumentPdf, formatCOP, pdfToBuffer } from "../services/pdfDocument";
import { facturaBalance, facturaStatusFor } from "../services/facturaBalance";
import { dateOnly } from "../services/dateRange";

export const facturasRouter = Router();
facturasRouter.use(requireAuth);

const requireVentas = requireRole(...ROLES.VENTAS);
facturasRouter.use(requireVentas);

/** Recalcula el estado de una factura según lo que se haya pagado hasta ahora. */
async function recalculateStatus(tx: TxClient, facturaId: number) {
  const factura = await tx.factura.findUniqueOrThrow({
    where: { id: facturaId },
    include: { items: true, payments: true },
  });
  if (factura.status === "anulada") return factura;

  const status = facturaStatusFor(factura);
  if (status !== factura.status) {
    await tx.factura.update({ where: { id: facturaId }, data: { status } });
  }
  return { ...factura, status };
}

facturasRouter.get("/", async (req, res) => {
  const clientId = req.query.clientId ? Number(req.query.clientId) : undefined;
  const status = req.query.status as string | undefined;

  const facturas = await prisma.factura.findMany({
    where: { clientId, status: status as any },
    include: { client: true, items: { include: { product: true } }, payments: true },
    orderBy: { createdAt: "desc" },
  });
  res.json(facturas);
});

facturasRouter.get("/:id/pdf", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "ID de factura inválido" });

  const factura = await prisma.factura.findUnique({
    where: { id },
    include: { client: true, items: { include: { product: true } }, payments: true },
  });
  if (!factura) return res.status(404).json({ error: "Factura no encontrada" });

  const { total, paid: pagado, saldo, pendiente } = facturaBalance(factura);
  const vencida = factura.dueDate != null && factura.dueDate < new Date() && pendiente;

  const doc = buildDocumentPdf({
    kind: "Factura",
    number: factura.invoiceNumber,
    cliente: factura.client.name,
    fecha: factura.createdAt,
    // Fecha "solo día": se muestra en UTC para que sea la tipeada (ver dateOnly).
    metaLines: factura.dueDate ? [`Vencimiento: ${factura.dueDate.toLocaleDateString("es-CO", { timeZone: "UTC" })}`] : undefined,
    items: factura.items.map((it) => ({
      producto: it.product.name,
      cantidad: Number(it.quantity),
      unitario: Number(it.unitPrice),
      medida: it.measure,
    })),
    totalLines: [
      { label: "Total", value: formatCOP(total) },
      { label: "Pagado", value: formatCOP(pagado) },
      { label: "Saldo", value: formatCOP(saldo), emphasis: true },
    ],
    stamp: vencida ? "Vencida" : undefined,
    notes: factura.notes,
  });
  const buffer = await pdfToBuffer(doc);

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${factura.invoiceNumber}.pdf"`);
  res.send(buffer);
});

const itemSchema = z.object({
  productId: z.number().int(),
  quantity: z.number().positive(),
  unitPrice: z.number().min(0).optional(),
  measure: z.string().optional(),
});

const createFacturaSchema = z.object({
  clientId: z.number().int(),
  notes: z.string().optional(),
  dueDate: z.string().optional(),
  items: z.array(itemSchema).min(1),
});

/** Crea una factura suelta (sin pedido de por medio). */
facturasRouter.post("/", requireVentas, async (req, res) => {
  const parsed = createFacturaSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const client = await prisma.client.findUnique({ where: { id: parsed.data.clientId } });
  if (!client) return res.status(404).json({ error: "Cliente no encontrado" });

  const products = await prisma.product.findMany({
    where: { id: { in: parsed.data.items.map((i) => i.productId) } },
  });
  const productById = new Map(products.map((p) => [p.id, p]));
  if (products.length !== new Set(parsed.data.items.map((i) => i.productId)).size) {
    return res.status(400).json({ error: "Uno o más productos no existen" });
  }

  const factura = await withSequentialNumberRetry(() =>
    prisma.$transaction(async (tx) => {
      const count = await tx.factura.count();
      const invoiceNumber = `FAC-${String(count + 1).padStart(5, "0")}`;

      return tx.factura.create({
        data: {
          invoiceNumber,
          clientId: parsed.data.clientId,
          notes: parsed.data.notes,
          dueDate: parsed.data.dueDate ? dateOnly(parsed.data.dueDate) : undefined,
          createdById: req.user!.userId,
          items: {
            create: parsed.data.items.map((item) => ({
              productId: item.productId,
              quantity: item.quantity,
              unitPrice: item.unitPrice ?? Number(productById.get(item.productId)!.unitPrice),
              measure: item.measure,
            })),
          },
        },
        include: { items: { include: { product: true } }, client: true },
      });
    })
  );

  res.status(201).json(factura);
});

const facturaDesdePedidoSchema = z.object({ dueDate: z.string().optional() }).optional();

/** Genera una factura a partir de la ÚLTIMA versión de un Pedido, copiando sus ítems. */
facturasRouter.post("/desde-pedido/:pedidoId", requireVentas, async (req, res) => {
  const parsedBody = facturaDesdePedidoSchema.safeParse(req.body);
  if (!parsedBody.success) return res.status(400).json({ error: parsedBody.error.flatten() });

  const pedidoId = Number(req.params.pedidoId);
  const pedido = await prisma.pedido.findUnique({
    where: { id: pedidoId },
    include: { versions: { orderBy: { versionNumber: "desc" }, take: 1, include: { items: true } } },
  });
  if (!pedido) return res.status(404).json({ error: "Pedido no encontrado" });

  const latestVersion = pedido.versions[0];
  if (!latestVersion || latestVersion.items.length === 0) {
    return res.status(400).json({ error: "El pedido no tiene ítems para facturar" });
  }
  // Solo pedidos ya aprobados (no borrador, pendiente ni cancelado).
  if (!["aprobado", "en_produccion", "despachado"].includes(pedido.status)) {
    return res.status(400).json({ error: "Solo se factura un pedido aprobado, en producción o despachado" });
  }

  let factura;
  try {
  factura = await withSequentialNumberRetry(() =>
    prisma.$transaction(async (tx) => {
      // Una sola factura vigente por pedido: con el pedido bloqueado, un
      // doble clic o dos personas a la vez no la duplican (revisión 2026-11-30).
      await tx.$queryRaw`SELECT id FROM pedidos WHERE id = ${pedido.id} FOR UPDATE`;
      const existing = await tx.factura.findFirst({ where: { pedidoId: pedido.id, status: { not: "anulada" } }, select: { invoiceNumber: true } });
      if (existing) throw new AlreadyInvoicedError(existing.invoiceNumber);
      const count = await tx.factura.count();
      const invoiceNumber = `FAC-${String(count + 1).padStart(5, "0")}`;

      return tx.factura.create({
        data: {
          invoiceNumber,
          clientId: pedido.clientId,
          pedidoId: pedido.id,
          dueDate: parsedBody.data?.dueDate ? dateOnly(parsedBody.data.dueDate) : undefined,
          createdById: req.user!.userId,
          items: {
            create: latestVersion.items.map((item) => ({
              productId: item.productId,
              quantity: item.quantity,
              unitPrice: item.unitPrice,
              measure: item.measure,
            })),
          },
        },
        include: { items: { include: { product: true } }, client: true },
      });
    })
  );
  } catch (err) {
    if (err instanceof AlreadyInvoicedError) {
      return res.status(400).json({ error: `Este pedido ya tiene la factura ${err.invoiceNumber}` });
    }
    throw err;
  }

  res.status(201).json(factura);
});

class AlreadyInvoicedError extends Error {
  constructor(public invoiceNumber: string) {
    super(invoiceNumber);
  }
}

facturasRouter.patch("/:id/anular", requireVentas, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "ID de factura inválido" });
  const factura = await prisma.factura.findUnique({ where: { id }, include: { _count: { select: { payments: true } } } });
  if (!factura) return res.status(404).json({ error: "Factura no encontrada" });
  // Con pagos no se anula: quedarían abonos colgando de una factura anulada.
  if (factura._count.payments > 0) {
    return res.status(400).json({ error: "La factura tiene pagos registrados: anulá primero los pagos" });
  }

  const updated = await prisma.factura.update({ where: { id }, data: { status: "anulada" } });
  res.json(updated);
});

/* ── Pagos ─────────────────────────────────────────────────────────── */

facturasRouter.get("/:id/payments", async (req, res) => {
  const facturaId = Number(req.params.id);
  const payments = await prisma.payment.findMany({ where: { facturaId }, orderBy: { paidAt: "desc" } });
  res.json(payments);
});

const createPaymentSchema = z.object({
  amount: z.number().positive(),
  method: z.enum(["efectivo", "transferencia", "cheque", "tarjeta", "otro"]),
  paidAt: z.string().optional(),
  notes: z.string().optional(),
});

/** Registra un abono. La factura recalcula sola su estado (emitida/parcial/pagada). */
facturasRouter.post("/:id/payments", requireVentas, async (req, res) => {
  const facturaId = Number(req.params.id);
  const parsed = createPaymentSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  if (!Number.isInteger(facturaId) || facturaId <= 0) return res.status(400).json({ error: "ID de factura inválido" });
  if (parsed.data.paidAt && Number.isNaN(new Date(parsed.data.paidAt).getTime())) {
    return res.status(400).json({ error: "Fecha de pago inválida" });
  }
  const factura = await prisma.factura.findUnique({ where: { id: facturaId } });
  if (!factura) return res.status(404).json({ error: "Factura no encontrada" });
  if (factura.status === "anulada") return res.status(400).json({ error: "La factura está anulada" });

  let payment;
  try {
  payment = await prisma.$transaction(async (tx) => {
    // El abono no puede pasarse del saldo (un cero de más dejaba saldo
    // negativo sin forma de corregirlo). Factura bloqueada: dos abonos a la
    // vez no se pasan juntos.
    await tx.$queryRaw`SELECT id FROM facturas WHERE id = ${facturaId} FOR UPDATE`;
    const current = await tx.factura.findUniqueOrThrow({ where: { id: facturaId }, include: { items: true, payments: true } });
    const { saldo } = facturaBalance(current);
    if (Math.round(parsed.data.amount * 100) > Math.round(saldo * 100)) throw new OverpaymentError(saldo);
    const created = await tx.payment.create({
      data: {
        facturaId,
        amount: parsed.data.amount,
        method: parsed.data.method,
        paidAt: parsed.data.paidAt ? new Date(parsed.data.paidAt) : undefined,
        notes: parsed.data.notes,
        createdById: req.user!.userId,
      },
    });
    await recalculateStatus(tx, facturaId);
    return created;
  });
  } catch (err) {
    if (err instanceof OverpaymentError) {
      return res.status(400).json({ error: `El abono es mayor que el saldo pendiente (${formatCOP(err.saldo)})` });
    }
    throw err;
  }

  res.status(201).json(payment);
});

class OverpaymentError extends Error {
  constructor(public saldo: number) {
    super("overpayment");
  }
}

const voidPaymentSchema = z.object({ reason: z.string().trim().min(3, "Escribí el motivo").max(300) });

/**
 * Anular un abono registrado por error (antes no había forma). Queda en la
 * Bitácora de auditoría con el pago completo y el motivo; la factura
 * recalcula su estado.
 */
facturasRouter.delete("/:id/payments/:paymentId", requireVentas, async (req, res) => {
  const facturaId = Number(req.params.id);
  const paymentId = Number(req.params.paymentId);
  if (!Number.isInteger(facturaId) || !Number.isInteger(paymentId)) return res.status(400).json({ error: "ID inválido" });
  const parsed = voidPaymentSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const payment = await prisma.payment.findFirst({ where: { id: paymentId, facturaId } });
  if (!payment) return res.status(404).json({ error: "Pago no encontrado" });

  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM facturas WHERE id = ${facturaId} FOR UPDATE`;
    // Primero se anota el motivo (queda en la auditoría como cambio) y luego se borra.
    await tx.payment.update({
      where: { id: paymentId },
      data: { notes: `${payment.notes ? `${payment.notes} · ` : ""}ANULADO por ${req.user!.name}: ${parsed.data.reason}` },
    });
    await tx.payment.delete({ where: { id: paymentId } });
    await recalculateStatus(tx, facturaId);
  });
  res.status(204).end();
});
