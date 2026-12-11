import "dotenv/config";
import express from "express";
import cookieParser from "cookie-parser";
import crypto from "crypto";
import path from "path";
import { fileURLToPath } from "url";

import { env } from "./utils/env.js";
import { ensureStockColumn, ensureStockSyncTriggers, DB_RESOLVED_PATH } from "./db.js";

import authRoutes from "./routes/auth.js";
import ordersRoutes from "./routes/orders.js";
import adminRoutes from "./routes/admin.js";
import catalogRoutes from "./routes/catalog.js";
import servicesRoutes from "./routes/services.js";
import supervisorRoutes from "./routes/supervisor.js";
import serviceProductsRoutes from "./routes/serviceProducts.js";
import reportsRoutes from "./routes/reports.js";
import depositoRoutes from "./routes/deposito.js";
import apiPublicaRoutes from "./routes/apiPublica.js";
import integracion360Routes from "./routes/integracion360.js";

import { verifyTransport as verifyMailerTransport } from "./utils/mailer.js";
import { createCorsMiddleware } from "./utils/corsConfig.js";

// ✅ CSRF middleware (debe ser middleware express: (req,res,next) => {})
import { requireCsrf } from "./utils/simpleCsrf.js";
import { startReminderJob } from "./utils/reminderJob.js";
import { startFlexxusMatchJob } from "./utils/flexxusMatchJob.js";
import { startFlexxusStockJob } from "./utils/flexxusStockJob.js";
import flexxusWebhookRoutes from "./routes/flexxusWebhook.js";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

// Seguridad: desactiva header X-Powered-By
app.disable("x-powered-by");

// ✅ Si estás detrás de Nginx/ALB/CloudFront
if (env.TRUST_PROXY) {
  // TRUST_PROXY=1 recomendado detrás de ALB/Nginx
  app.set("trust proxy", env.TRUST_PROXY === "1" ? 1 : env.TRUST_PROXY);
}

// ✅ CORS (debe permitir credentials si usás cookies)
app.use(createCorsMiddleware());

// Avisos de Flexxus: antes de express.json porque la firma va sobre el cuerpo crudo.
app.use("/flexxus/webhook", flexxusWebhookRoutes);

// ✅ Body + cookies (cookies deben estar antes del CSRF)
app.use(express.json());
app.use(cookieParser());

console.log("[db] PATH:", DB_RESOLVED_PATH);

// =========================
// 1) CSRF TOKEN ENDPOINT
// =========================
app.get("/csrf-token", (req, res) => {
  let token = req.cookies?.csrf_token;
  if (!token) token = crypto.randomBytes(16).toString("hex");

  res.cookie("csrf_token", token, {
    httpOnly: false, // el frontend lo lee para mandarlo en X-CSRF-Token
    sameSite: "lax",
    secure: env.NODE_ENV === "production", // true con HTTPS real (y trust proxy correcto)
    maxAge: 12 * 60 * 60 * 1000,
    path: "/",
  });

  return res.json({ csrfToken: token });
});

// =========================
// 2) HEALTHCHECK
// =========================
app.get("/_health", (_req, res) => res.json({ ok: true }));

// =========================
// 2.b) API PÚBLICA DE SÓLO LECTURA (para otras áreas)
// =========================
// Va ANTES del CSRF a propósito: es una API servidor-a-servidor que se
// autentica con un token fijo (Authorization: Bearer), no con cookies, así que
// un consumidor externo no tiene ni puede tener un token CSRF. No usa sesión,
// sólo acepta GET y el token determina de qué empresa son los datos.
// Integración con 360 (alta de servicios). Va ANTES de apiPublicaRoutes: ese
// router está montado en /v1 y rechaza con 405 todo lo que no sea GET, así que
// si quedara después se comería los POST de 360. Mismo motivo que arriba para
// ir antes del CSRF: servidor-a-servidor con token propio.
app.use("/v1/360", integracion360Routes);
app.use("/v1", apiPublicaRoutes);

// =========================
// 3) CSRF VALIDATION REAL
// =========================
// OJO: sin paréntesis. Es middleware express ya listo.
app.use(requireCsrf);

// =========================
// 4) RUTAS PROTEGIDAS
// =========================
app.use("/auth", authRoutes);
app.use("/orders", ordersRoutes);
app.use("/admin", adminRoutes);
app.use("/catalog", catalogRoutes);
app.use("/services", servicesRoutes);
app.use("/supervisor", supervisorRoutes);
app.use("/service-products", serviceProductsRoutes);
app.use("/api/reports", reportsRoutes);
app.use("/reports", reportsRoutes);
app.use("/deposito", depositoRoutes);

// =========================
// DB init (si esto es idempotente, OK)
// =========================
ensureStockColumn();
ensureStockSyncTriggers();

// =========================
// START SERVER
// =========================
const PORT = env.PORT || 4000;

app.listen(PORT, "0.0.0.0", async () => {
  const host = env.APP_BASE_URL || `http://localhost:${PORT}`;
  console.log(`✅ [server] Running on ${host}`);

  // Verificación SMTP (NO imprime secretos)
  const forceVerify = /^(1|true|yes|on)$/i.test(
    String(process.env.MAIL_VERIFY_ON_BOOT || "").trim()
  );

  const result = await verifyMailerTransport({ force: forceVerify });

  if (result?.ok) {
    console.log("📧 Mailer verificado correctamente");
  } else if (result?.skipped) {
    console.log(`📧 Mailer verificación omitida (${result.reason})`);
  } else {
    console.warn(`⚠️ Mailer no verificado: ${result?.reason || "unknown"}`);
  }
   startReminderJob();
   startFlexxusMatchJob();
   try { startFlexxusStockJob(); } catch (e) { console.error("[flexxus stock] no arrancó:", e?.message || e); }
});
