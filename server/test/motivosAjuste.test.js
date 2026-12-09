import { test } from "node:test";
import assert from "node:assert/strict";
import { MOTIVOS_AJUSTE, leerMotivoAjuste } from "../src/motivosAjuste.js";
import { MOTIVOS_AJUSTE as DEL_PANEL, pedirMotivoAjuste } from "../../client/src/utils/motivosAjuste.js";

test("el panel y el servidor usan la misma lista", () => {
  assert.deepEqual(DEL_PANEL, MOTIVOS_AJUSTE);
});

test("sin motivo válido no hay ajuste; 'Otro' pide observación", () => {
  assert.ok(leerMotivoAjuste({}).error);
  assert.ok(leerMotivoAjuste({ motivo: "porque sí" }).error);
  assert.ok(leerMotivoAjuste({ motivo: "Otro" }).error);
  assert.deepEqual(leerMotivoAjuste({ motivo: "Otro", observacion: " faltó 1 " }), { motivo: "Otro", observacion: "faltó 1" });
  assert.deepEqual(leerMotivoAjuste({ motivo: "Rotura o vencimiento" }), { motivo: "Rotura o vencimiento", observacion: null });
});

test("el panel pregunta por número y repite si el número no existe", () => {
  const respuestas = ["99", "3", "se cayó una caja"];
  assert.deepEqual(pedirMotivoAjuste("x", () => respuestas.shift()), { motivo: "Rotura o vencimiento", observacion: "se cayó una caja" });
  assert.equal(pedirMotivoAjuste("x", () => null), null, "cancelar no guarda nada");
});