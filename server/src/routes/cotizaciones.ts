import { Router } from "express";
import { z } from "zod";
import { prisma } from "../prisma";
import { dateOnly } from "../services/dateRange";
import { requireAuth, requireRole, ROLES } from "../middleware/auth";
import { withSequentialNumberRetry } from "../services/sequentialNumber";
import { buildDocumentPdf, formatCOP, pdfToBuffer } from "../services/pdfDocument";

export const cotizacionesRouter = Router();
cotizacionesRouter.use(requireAuth);

const requireVentas = requireRole(...ROLES.VENTAS);
cotizacionesRouter.use(requireVentas);

cotizacionesRouter.get("/", async (req, res) => {
  const clientId = req.query.clientId ? Number(req.query.clientId) : undefined;
  const cotizaciones = await prisma.cotizacion.findMany({
    where: { clientId },
    include: { client: true, items: { include: { product: true } } },
    orderBy: { createdAt: "desc" },
  });
  res.json(cotizaciones);
});

const ID_ERROR = { error: "ID de cotización inválido" };

cotizacionesRouter.get("/:id/pdf", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json(ID_ERROR);

  const cotizacion = await prisma.cotizacion.findUnique({
    where: { id },
    include: { client: true, items: { include: { product: true } } },
  });
  if (!cotizacion) return res.status(404).json({ error: "Cotización no encontrada" });

  const total = cotizacion.items.reduce((sum, it) => sum + Number(it.quantity) * Number(it.unitPrice), 0);

  const doc = buildDocumentPdf({
    kind: "Cotización",
    number: cotizacion.quoteNumber,
    cliente: cotizacion.client.name,
    fecha: cotizacion.createdAt,
    metaLines: cotizacion.validUntil ? [`Válida hasta: ${cotizacion.validUntil.toLocaleDateString("es-CO", { timeZone: "UTC" })}`] : undefined,
    items: cotizacion.items.map((it) => ({
      producto: it.product.name,
      cantidad: Number(it.quantity),
      unitario: Number(it.unitPrice),
      medida: it.measure,
    })),
    totalLines: [{ label: "Total", value: formatCOP(total), emphasis: true }],
    notes: cotizacion.notes,
  });
  const buffer = await pdfToBuffer(doc);

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${cotizacion.quoteNumber}.pdf"`);
  res.send(buffer);
});

const itemSchema = z.object({
  productId: z.number().int(),
  quantity: z.number().positive(),
  unitPrice: z.number().min(0).optional(),
  measure: z.string().optional(),
});

const createCotizacionSchema = z.object({
  clientId: z.number().int(),
  validUntil: z.string().optional(),
  notes: z.string().optional(),
  items: z.array(itemSchema).min(1),
});

/**
 * Crea una cotización con numeración consecutiva (COT-00001, ...).
 * Si un ítem no trae `unitPrice`, se toma el precio actual del catálogo.
 */
cotizacionesRouter.post("/", requireVentas, async (req, res) => {
  const parsed = createCotizacionSchema.safeParse(req.body);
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

  const cotizacion = await withSequentialNumberRetry(() =>
    prisma.$transaction(async (tx) => {
    const count = await tx.cotizacion.count();
    const quoteNumber = `COT-${String(count + 1).padStart(5, "0")}`;

    return tx.cotizacion.create({
      data: {
        quoteNumber,
        clientId: parsed.data.clientId,
        validUntil: parsed.data.validUntil ? dateOnly(parsed.data.validUntil) : undefined,
        notes: parsed.data.notes,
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

  res.status(201).json(cotizacion);
});

const updateStatusSchema = z.object({
  status: z.enum(["borrador", "enviada", "aceptada", "rechazada", "expirada"]),
});

cotizacionesRouter.patch("/:id/status", requireVentas, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json(ID_ERROR);
  const parsed = updateStatusSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const cotizacion = await prisma.cotizacion.findUnique({ where: { id } });
  if (!cotizacion) return res.status(404).json({ error: "Cotización no encontrada" });

  const updated = await prisma.cotizacion.update({ where: { id }, data: { status: parsed.data.status } });
  res.json(updated);
});

/**
 * Convierte la cotización en un Pedido nuevo (v1), copiando sus ítems tal
 * cual. La cotización no se borra ni se modifica, solo queda enlazada.
 */
class AlreadyConvertedError extends Error {}

cotizacionesRouter.post("/:id/convertir-a-pedido", requireVentas, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json(ID_ERROR);
  const cotizacion = await prisma.cotizacion.findUnique({
    where: { id },
    include: { items: true },
  });
  if (!cotizacion) return res.status(404).json({ error: "Cotización no encontrada" });
  if (cotizacion.items.length === 0) return res.status(400).json({ error: "La cotización no tiene ítems" });
  if (cotizacion.status !== "aceptada") {
    return res.status(400).json({ error: "Solo se puede convertir una cotización aceptada por el cliente" });
  }
  const existingPedido = await prisma.pedido.findUnique({ where: { cotizacionId: cotizacion.id }, select: { id: true } });
  if (existingPedido) {
    return res.status(400).json({ error: "Esta cotización ya fue convertida a pedido" });
  }

  let pedido;
  try {
    pedido = await withSequentialNumberRetry(() =>
      prisma.$transaction(async (tx) => {
      // Re-chequea DENTRO de la transacción, no solo antes: con
      // @prisma/adapter-pg el P2002 del `@unique` de cotizacionId no trae
      // `err.meta.target` (viene undefined), así que no se puede traducir el
      // choque de la unique a un 400 leyendo el error -- hay que evitar que
      // ocurra re-chequeando acá adentro, mismo patrón que from-pedido-item
      // en productionOrders.ts.
      const raceExisting = await tx.pedido.findUnique({ where: { cotizacionId: cotizacion.id }, select: { id: true } });
      if (raceExisting) throw new AlreadyConvertedError();

      const count = await tx.pedido.count();
      const orderNumber = `PED-${String(count + 1).padStart(5, "0")}`;

      return tx.pedido.create({
        data: {
          orderNumber,
          clientId: cotizacion.clientId,
          cotizacionId: cotizacion.id,
          status: "borrador",
          currentVersion: 1,
          createdById: req.user!.userId,
          versions: {
            create: {
              versionNumber: 1,
              status: "borrador",
              createdById: req.user!.userId,
              items: {
                create: cotizacion.items.map((item) => ({
                  productId: item.productId,
                  quantity: item.quantity,
                  unitPrice: item.unitPrice,
                  measure: item.measure,
                })),
              },
            },
          },
        },
        include: { versions: { include: { items: true } } },
      });
      })
    );
  } catch (err) {
    if (err instanceof AlreadyConvertedError) {
      return res.status(400).json({ error: "Esta cotización ya fue convertida a pedido" });
    }
    throw err;
  }

  res.status(201).json(pedido);
});
