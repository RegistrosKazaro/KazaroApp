// Cálculos del comprobante de compra (factura, nota de crédito o de débito).
// El servidor vuelve a validar todo: esto es para que la pantalla avise antes.
export const ALICUOTAS = [21, 10.5, 27, 5, 2.5];
export const cent = (v) => Math.round((Number(v) || 0) * 100);
export const discrimina = (letra) => letra === "A" || letra === "M";

export const comprobanteVacio = (ficha) => ({
  letra: ficha.letras[0], puntoVenta: "", numero: "", noGravado: "", exento: "", impuestosInternos: "", total: "",
  alicuotas: Object.fromEntries(ALICUOTAS.map((a) => [a, { neto: "", iva: "" }])), percepciones: [],
});

/** Lo que suma la factura según lo cargado, en centavos. El IVA en blanco se calcula. */
export function sumaComprobante(c) {
  const conIva = discrimina(c.letra);
  const iva = conIva ? ALICUOTAS.reduce((s, a) => {
    const { neto, iva: v } = c.alicuotas[a];
    return s + cent(neto) + (v === "" ? Math.round(cent(neto) * a / 100) : cent(v));
  }, 0) : 0;
  const perc = c.percepciones.reduce((s, x) => s + (x.tipo === "IVA" && !conIva ? 0 : cent(x.importe)), 0);
  return iva + perc + cent(c.noGravado) + cent(c.exento) + cent(c.impuestosInternos);
}

/** Lo que viaja al servidor: él vuelve a validar todo. */
export const comprobanteParaEnviar = (c) => ({
  letra: c.letra, puntoVenta: Number(c.puntoVenta), numero: Number(c.numero),
  alicuotas: discrimina(c.letra)
    ? ALICUOTAS.filter((a) => c.alicuotas[a].neto !== "").map((a) => ({
        alicuota: a, neto: Number(c.alicuotas[a].neto), iva: c.alicuotas[a].iva === "" ? null : Number(c.alicuotas[a].iva) }))
    : [],
  percepciones: c.percepciones.filter((x) => discrimina(c.letra) || x.tipo !== "IVA")
    .map((x) => ({ tipo: x.tipo, jurisdiccion: x.tipo === "IIBB" ? x.jurisdiccion : null, importe: Number(x.importe) })),
  noGravado: Number(c.noGravado) || 0, exento: Number(c.exento) || 0,
  impuestosInternos: Number(c.impuestosInternos) || 0, total: Number(c.total),
});
