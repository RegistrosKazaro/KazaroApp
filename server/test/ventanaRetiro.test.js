// Ventana de retiro (10/12/2026): al dejar un pedido listo para retirar se
// indica desde qué día y en qué horario; eso va en el mail y de ahí sale el
// contador de días que estuvo esperando.
import { test } from "node:test";
import assert from "node:assert/strict";
import { leerVentana, diasEntre, textoVentana } from "../src/ventanaRetiro.js";

const HOY = "2026-12-10";

test("acepta hoy o un día posterior, con horario desde < hasta", () => {
  assert.deepEqual(leerVentana({ retiroFecha: "2026-12-11", retiroDesde: "08:00", retiroHasta: "16:00" }, HOY),
    { fecha: "2026-12-11", desde: "08:00", hasta: "16:00" });
  assert.equal(leerVentana({ retiroFecha: HOY, retiroDesde: "13:30", retiroHasta: "17:00" }, HOY).fecha, HOY);
});

test("rechaza lo que no sirve para avisarle al supervisor", () => {
  const ok = { retiroFecha: HOY, retiroDesde: "08:00", retiroHasta: "16:00" };
  assert.throws(() => leerVentana({}, HOY), /qué día/);
  assert.throws(() => leerVentana({ ...ok, retiroFecha: "2026-12-09" }, HOY), /anterior a hoy/);
  assert.throws(() => leerVentana({ ...ok, retiroDesde: "" }, HOY), /horario/);
  assert.throws(() => leerVentana({ ...ok, retiroDesde: "25:00" }, HOY), /horario/);
  assert.throws(() => leerVentana({ ...ok, retiroDesde: "16:00", retiroHasta: "08:00" }, HOY), /antes del/);
});

test("cuenta días enteros, sin correrse por la hora", () => {
  assert.equal(diasEntre("2026-12-10", "2026-12-10"), 0);
  assert.equal(diasEntre("2026-12-01", "2026-12-10"), 9);
  assert.equal(diasEntre("2026-11-30", "2026-12-01"), 1);
  assert.equal(diasEntre("2026-12-12", "2026-12-10"), 0, "todavía no disponible: no cuenta negativo");
  assert.equal(diasEntre(null, "2026-12-10"), null);
});

test("el texto del mail dice el día de la semana y el horario", () => {
  assert.equal(textoVentana({ fecha: "2026-12-11", desde: "08:00", hasta: "16:00" }), "viernes 11/12/2026, de 08:00 a 16:00 hs");
});
