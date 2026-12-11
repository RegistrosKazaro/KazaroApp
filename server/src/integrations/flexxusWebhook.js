// Avisos de Flexxus (Conectores Outbound): Flexxus nos manda un POST cada vez que
// cambia algo. Sólo nos importa el stock del depósito central.
//
// El aviso NO escribe el stock: despierta la sincronización de flexxusStockJob.js,
// que vuelve a leer /stock con todos sus frenos (códigos repetidos, freno de ceros,
// movimientos todavía no cargados en Flexxus, uniformes afuera). Motivos:
//   - el aviso trae CODIGOARTICULO; la app usa CODIGOPARTICULAR (lo resuelve la lectura);
//   - "stockReal" en un movimiento de casilleros puede ser el del casillero/lote, no el total;
//   - si un aviso se pierde o llega desordenado, la lectura igual deja todo bien.
//
// FLEXXUS_WEBHOOK_SECRET: la clave HMAC que se carga en el panel de Flexxus.
// Sin clave, el receptor está apagado (503).
import crypto from "crypto";
import { DEPOSITO_CENTRAL } from "./flexxusDepositos.js";

// Flexxus firma "{timestamp}.{body}"; un aviso más viejo que esto se rechaza (anti-replay).
const VENTANA_MS = 5 * 60 * 1000;

export function ensureTablaAvisos(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS flexxus_avisos (
    sequence    INTEGER PRIMARY KEY,
    event_type  TEXT,
    articulo    TEXT,
    deposito    TEXT,
    movido      REAL,
    occurred_at TEXT,
    recibido_at TEXT DEFAULT (datetime('now'))
  )`);
}

/** true si la firma corresponde al cuerpo tal cual llegó (bytes crudos, no el JSON re-armado). */
export function firmaValida({ secreto, firma, timestamp, cuerpo, ahora = Date.now() }) {
  if (!secreto || !firma || !timestamp || !Buffer.isBuffer(cuerpo)) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(ahora - ts) > VENTANA_MS) return false;
  const esperada = "sha256=" + crypto.createHmac("sha256", secreto)
    .update(Buffer.concat([Buffer.from(`${timestamp}.`), cuerpo])).digest("hex");
  const a = Buffer.from(String(firma)), b = Buffer.from(esperada);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Procesa un aviso ya verificado. Devuelve { relevante, repetido }.
 * Relevante = movimiento de stock del depósito central: hay que releer el stock.
 * El resto (otros depósitos, precios, catálogo) se responde 200 y se ignora.
 */
export function procesarAviso(db, sobre) {
  const d = sobre?.data ?? {};
  const relevante = sobre?.event_type === "inventory.stock.set"
    && String(d.codigoDeposito ?? "").trim() === DEPOSITO_CENTRAL;
  if (!relevante) return { relevante: false, repetido: false };
  const seq = Number(sobre.sequence);
  if (!Number.isSafeInteger(seq)) return { relevante: true, repetido: false };
  // Flexxus puede mandar el mismo aviso más de una vez: la secuencia lo identifica.
  const r = db.prepare(`INSERT OR IGNORE INTO flexxus_avisos (sequence, event_type, articulo, deposito, movido, occurred_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(seq, sobre.event_type, String(d.codigoArticulo ?? ""), DEPOSITO_CENTRAL,
    Number.isFinite(Number(d.cantidadMovida)) ? Number(d.cantidadMovida) : null, String(sobre.occurred_at ?? ""));
  db.prepare(`DELETE FROM flexxus_avisos WHERE recibido_at < datetime('now', '-30 days')`).run();
  return { relevante: true, repetido: r.changes === 0 };
}
