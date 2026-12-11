import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { ensureTablaAvisos, firmaValida, procesarAviso } from "../src/integrations/flexxusWebhook.js";

const SECRETO = "clave-de-prueba";
const firmar = (ts, cuerpo, secreto = SECRETO) =>
  "sha256=" + crypto.createHmac("sha256", secreto).update(`${ts}.${cuerpo}`).digest("hex");

test("firma: acepta la de Flexxus y rechaza cambios, otra clave y avisos viejos", () => {
  const ahora = Date.parse("2026-12-11T15:00:00Z");
  const ts = String(ahora - 1000);
  const cuerpo = JSON.stringify({ event_type: "inventory.stock.set" });
  const ok = { secreto: SECRETO, timestamp: ts, cuerpo: Buffer.from(cuerpo), ahora };
  assert.equal(firmaValida({ ...ok, firma: firmar(ts, cuerpo) }), true);
  assert.equal(firmaValida({ ...ok, firma: firmar(ts, cuerpo + " ") }), false, "cuerpo tocado");
  assert.equal(firmaValida({ ...ok, firma: firmar(ts, cuerpo, "otra") }), false, "otra clave");
  const viejo = String(ahora - 10 * 60000);
  assert.equal(firmaValida({ ...ok, timestamp: viejo, firma: firmar(viejo, cuerpo) }), false, "reenvío viejo");
  assert.equal(firmaValida({ ...ok, secreto: "", firma: firmar(ts, cuerpo, "") }), false, "sin clave, apagado");
  assert.equal(firmaValida({ ...ok, firma: undefined }), false);
});

test("avisos: sólo el stock del depósito central cuenta, y un repetido no cuenta dos veces", () => {
  const db = new Database(":memory:");
  ensureTablaAvisos(db);
  const aviso = (sequence, deposito, tipo = "inventory.stock.set") => ({
    event_type: tipo, sequence, occurred_at: "2026-12-11T15:00:00.000Z",
    data: { codigoArticulo: "00022", codigoDeposito: deposito, cantidadMovida: -5, stockReal: 10 },
  });
  assert.deepEqual(procesarAviso(db, aviso(1, "001")), { relevante: true, repetido: false });
  assert.deepEqual(procesarAviso(db, aviso(1, "001")), { relevante: true, repetido: true });
  assert.deepEqual(procesarAviso(db, aviso(2, "005")), { relevante: false, repetido: false }, "depósito de un servicio");
  assert.deepEqual(procesarAviso(db, aviso(3, "001", "pricing.price.set")), { relevante: false, repetido: false });
  assert.deepEqual(procesarAviso(db, null), { relevante: false, repetido: false });
  assert.deepEqual(db.prepare("SELECT sequence, articulo, movido FROM flexxus_avisos").all(), [{ sequence: 1, articulo: "00022", movido: -5 }]);
});
