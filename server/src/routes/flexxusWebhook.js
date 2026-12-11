// POST /flexxus/webhook — receptor de los avisos de Flexxus. Va montado en index.js
// ANTES de express.json: la firma se calcula sobre los bytes crudos del cuerpo.
import express, { Router } from "express";
import { db } from "../db.js";
import { ensureTablaAvisos, firmaValida, procesarAviso } from "../integrations/flexxusWebhook.js";
import { despertarSincronizacion } from "../utils/flexxusStockJob.js";

const router = Router();
let tablaLista = false;

router.post("/", express.raw({ type: "*/*", limit: "1mb" }), (req, res) => {
  const secreto = String(process.env.FLEXXUS_WEBHOOK_SECRET ?? "").trim();
  if (!secreto) return res.status(503).json({ error: "receptor apagado" });
  // 403 y no 401: para Flexxus un 401 significa "volvé a loguearte y reintentá".
  if (!firmaValida({ secreto, firma: req.get("x-signature"), timestamp: req.get("x-timestamp"), cuerpo: req.body })) {
    return res.status(403).json({ error: "firma inválida" });
  }
  let sobre;
  try { sobre = JSON.parse(req.body.toString("utf8")); } catch { return res.status(400).json({ error: "JSON inválido" }); }
  try {
    if (!tablaLista) { ensureTablaAvisos(db); tablaLista = true; }
    const r = procesarAviso(db, sobre);
    if (r.relevante && !r.repetido) despertarSincronizacion();
    return res.json({ ok: true });
  } catch (e) {
    // 500: Flexxus lo reintenta solo.
    console.error("[flexxus aviso]", e?.message || e);
    return res.status(500).json({ error: "no se pudo procesar" });
  }
});

export default router;
