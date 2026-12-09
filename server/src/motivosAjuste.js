// Motivos de ajuste de stock, como los de Flexxus (motivosajustestock):
// todo cambio de stock hecho a mano tiene que decir por qué.
// La misma lista está en client/src/utils/motivosAjuste.js (un test controla que sean iguales).
export const MOTIVOS_AJUSTE = [
  "Conteo de inventario",
  "Devolución",
  "Rotura o vencimiento",
  "Pérdida o faltante",
  "Corrección de carga",
  "Stock inicial",
  "Otro",
];

/** Lee motivo y observación del pedido. Devuelve { motivo, observacion } o { error }. */
export function leerMotivoAjuste(body = {}) {
  const motivo = String(body?.motivo ?? "").trim();
  const observacion = String(body?.observacion ?? "").trim().slice(0, 300);
  if (!MOTIVOS_AJUSTE.includes(motivo)) return { error: "Elegí el motivo del ajuste de stock." };
  if (motivo === "Otro" && !observacion) return { error: "Con el motivo \"Otro\" la observación es obligatoria." };
  return { motivo, observacion: observacion || null };
}
