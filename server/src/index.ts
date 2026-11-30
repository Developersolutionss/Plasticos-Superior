import "dotenv/config";
// El VPS está en UTC: sin esto los límites de "día" de los reportes y
// filtros quedaban corridos 5 horas (un rollo de las 7:30 p. m. caía al día
// siguiente). Las fechas se siguen guardando en UTC en la base.
process.env.TZ = process.env.TZ || "America/Bogota";
import express from "express";
import cors from "cors";
import path from "path";
import { authRouter } from "./routes/auth";
import { clientsRouter } from "./routes/clients";
import { inventoryRouter } from "./routes/inventory";
import { rawMaterialsRouter } from "./routes/rawMaterials";
import { productsRouter } from "./routes/products";
import { usersRouter } from "./routes/users";
import { notificationsRouter } from "./routes/notifications";
import { productionRouter } from "./routes/production";
import { productionOrdersRouter } from "./routes/productionOrders";
import { bultoLabelsRouter } from "./routes/bultoLabels";
import { rollTransfersRouter } from "./routes/rollTransfers";
import { dispatchesRouter } from "./routes/dispatches";
import { cotizacionesRouter } from "./routes/cotizaciones";
import { pedidosRouter } from "./routes/pedidos";
import { facturasRouter } from "./routes/facturas";
import { whatsappWebhookRouter } from "./routes/whatsappWebhook";
import { auditLogRouter } from "./routes/auditLog";
import { warehouseRouter } from "./routes/warehouse";
import { publicLocationRouter } from "./routes/publicLocation";
import { dashboardRouter } from "./routes/dashboard";
import { exportRouter } from "./routes/export";
import { InvalidDateError } from "./services/dateRange";
import { printersRouter, printJobsRouter, printAgentRouter } from "./routes/printers";
import { scheduleFrecuentesReset } from "./services/frecuentesReset";
import { scheduleStalledAlerts } from "./services/stalledAlerts";
import { ensureProductColorsLoaded } from "./services/productColors";

const app = express();

// Detrás de nginx: la IP real del visitante viene en X-Forwarded-For (para
// el registro de auditoría y los límites de intentos por IP).
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  next();
});
app.use(cors());
// Se guarda el cuerpo crudo para poder verificar la firma de Meta en el
// webhook de WhatsApp (ver routes/whatsappWebhook.ts).
app.use(
  express.json({
    verify: (req, _res, buf) => {
      (req as unknown as { rawBody?: Buffer }).rawBody = buf;
    },
  })
);

app.get("/health", (_req, res) => res.json({ ok: true }));

// Solo las fotos de clientes son públicas (el navegador las pide directo en
// <img src="/api/uploads/clients/...">). Los adjuntos de pedidos y de OPs ya
// NO se sirven acá: se bajan con sesión por sus rutas /download. Y solo se
// entregan imágenes, con nosniff y una CSP que impide ejecutar nada aunque
// alguien suba un archivo disfrazado (revisión de seguridad 2026-11-30).
const IMAGE_EXT = /\.(png|jpe?g|jfif|webp)$/i;
app.use(
  "/api/uploads/clients",
  (req, res, next) => (IMAGE_EXT.test(req.path) ? next() : res.status(404).end()),
  express.static(path.join(__dirname, "..", "uploads", "clients"), {
    setHeaders: (res) => {
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    },
  })
);

app.use("/api/auth", authRouter);
app.use("/api/clients", clientsRouter);
app.use("/api/inventory", inventoryRouter);
app.use("/api/raw-materials", rawMaterialsRouter);
app.use("/api/products", productsRouter);
app.use("/api/users", usersRouter);
app.use("/api/notifications", notificationsRouter);
app.use("/api/production", productionRouter);
app.use("/api/production-orders", productionOrdersRouter);
app.use("/api/bulto-labels", bultoLabelsRouter);
app.use("/api/roll-transfers", rollTransfersRouter);
app.use("/api/dispatches", dispatchesRouter);
app.use("/api/cotizaciones", cotizacionesRouter);
app.use("/api/pedidos", pedidosRouter);
app.use("/api/facturas", facturasRouter);
app.use("/api/audit-log", auditLogRouter);
app.use("/api/warehouse", warehouseRouter);
// A propósito sin requireAuth — ver publicLocation.ts.
app.use("/api/public/locations", publicLocationRouter);
app.use("/api/dashboard", dashboardRouter);
app.use("/api/printers", printersRouter);
app.use("/api/print-jobs", printJobsRouter);
// Puente de impresión del PC de planta: se autentica con el token de su impresora, no con sesión de usuario.
app.use("/api/print-agent", printAgentRouter);
app.use("/api/export", exportRouter);
app.use("/webhook/whatsapp", whatsappWebhookRouter);

const port = process.env.PORT ? Number(process.env.PORT) : 4000;
// Manejador de errores final: una fecha mal escrita es un 400 claro; lo
// demás, un 500 con mensaje genérico en español (y el detalle en el log).
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err instanceof InvalidDateError) return res.status(400).json({ error: `Fecha inválida: ${err.message}` });
  console.error(err);
  if (res.headersSent) return;
  res.status(500).json({ error: "Error interno del servidor" });
});

app.listen(port, () => {
  console.log(`API escuchando en http://localhost:${port}`);
});

// Reset semanal del contador de visitas de clientes ("Frecuentes").
scheduleFrecuentesReset();
// Avisos a Gestión: OPs estancadas y rollos en tránsito hace mucho.
scheduleStalledAlerts();
// Colores agregados desde el catálogo (los usan productos y OPs).
ensureProductColorsLoaded().catch((err) => console.error("[colores] no se pudieron cargar los colores agregados:", err));
