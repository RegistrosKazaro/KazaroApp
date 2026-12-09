// La misma lista que en server
export const MOTIVOS_AJUSTE = [
  "Conteo de inventario",
  "Devolución",
  "Rotura o vencimiento",
  "Pérdida o faltante",
  "Corrección de carga",
  "Stock inicial",
  "Otro",
];

export function pedirMotivoAjuste(detalle, preguntar = (texto) => window.prompt(texto, "")) {
  const lista = MOTIVOS_AJUSTE.map((m, i) => `${i + 1}) ${m}`).join("\n");
  for (;;) {
    const n = preguntar(`${detalle}\n\n¿Por qué cambia el stock? Escribí el número:\n${lista}`);
    if (n === null) return null;
    const motivo = MOTIVOS_AJUSTE[Number(n) - 1];
    if (!motivo) continue; 
    const obs = preguntar(motivo === "Otro" ? "Observación (obligatoria):" : "Observación (opcional):");
    if (obs === null) return null;
    return { motivo, observacion: obs.trim() };
  }
}