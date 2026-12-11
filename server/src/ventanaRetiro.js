// Ventana de retiro: al marcar un pedido "listo para retirar" el depósito dice
// desde qué día y en qué horario se puede pasar a buscarlo. Va en el mail al
// supervisor y de ahí sale el contador de días que estuvo esperando.
// Las fechas y horas son las de Argentina, tal como las escribe el depósito.

import { diaAr } from "./utils/fechas.js";

const falla = (mensaje) => Object.assign(new Error(mensaje), { status: 400 });
const HORA = /^([01]\d|2[0-3]):[0-5]\d$/;

export const hoyAr = () => diaAr(new Date().toISOString());

export function ensureVentanaRetiro(db) {
  const cols = db.prepare("PRAGMA table_info(Pedidos)").all().map((c) => c.name.toLowerCase());
  for (const c of ["retiro_fecha", "retiro_hora_desde", "retiro_hora_hasta",
    "pendiente_retiro_fecha", "pendiente_retiro_hora_desde", "pendiente_retiro_hora_hasta"]) {
    if (!cols.includes(c)) db.exec(`ALTER TABLE Pedidos ADD COLUMN ${c} TEXT DEFAULT NULL`);
  }
  // Cuánto de lo pendiente de cada línea se liberó para esta entrega (el resto sigue pendiente).
  const itemCols = db.prepare("PRAGMA table_info(PedidoItems)").all().map((c) => c.name.toLowerCase());
  if (itemCols.length && !itemCols.includes("pendiente_listo")) {
    db.exec(`ALTER TABLE PedidoItems ADD COLUMN pendiente_listo REAL NOT NULL DEFAULT 0`);
  }
}

/** Valida lo que manda el depósito: día (hoy o después) y horario desde < hasta. */
export function leerVentana(body = {}, hoy = hoyAr()) {
  const fecha = String(body.retiroFecha ?? "").trim();
  const desde = String(body.retiroDesde ?? "").trim();
  const hasta = String(body.retiroHasta ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || Number.isNaN(Date.parse(`${fecha}T12:00:00Z`))) {
    throw falla("Indicá desde qué día se puede retirar.");
  }
  if (fecha < hoy) throw falla("El día de retiro no puede ser anterior a hoy.");
  if (!HORA.test(desde) || !HORA.test(hasta)) throw falla("Indicá el horario de retiro (desde y hasta).");
  if (desde >= hasta) throw falla("El horario de retiro: el 'desde' tiene que ser antes del 'hasta'.");
  return { fecha, desde, hasta };
}

/** Días enteros entre dos días "aaaa-mm-dd" (0 si es el mismo día). */
export function diasEntre(desdeDia, hastaDia) {
  if (!desdeDia || !hastaDia) return null;
  const d = (Date.parse(`${hastaDia}T12:00:00Z`) - Date.parse(`${desdeDia}T12:00:00Z`)) / 86400000;
  return Number.isFinite(d) ? Math.max(0, Math.round(d)) : null;
}

const DIAS = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];

/** "jueves 11/12/2026, de 08:00 a 16:00 hs" */
export function textoVentana({ fecha, desde, hasta }) {
  if (!fecha) return null;
  const [a, m, d] = fecha.split("-");
  const dia = DIAS[new Date(`${fecha}T12:00:00Z`).getUTCDay()];
  return `${dia} ${d}/${m}/${a}${desde && hasta ? `, de ${desde} a ${hasta} hs` : ""}`;
}
