// Factura de compra (parte 3b de la réplica de Flexxus).
// Valida el comprobante del proveedor como lo pide ARCA: la letra tiene que
// corresponder a su condición de IVA, el IVA a cada alícuota, y el total tiene
// que cerrar al centavo con lo que dice el papel. Si no cierra, no entra.

import { CONDICIONES_IVA, PROVINCIAS } from "./proveedores.js";
import { ahoraUtcSql, diaAr } from "./utils/fechas.js";

const falla = (status, mensaje) => Object.assign(new Error(mensaje), { status });

export const LETRAS = ["A", "M", "B", "C", "E"];
export const ALICUOTAS = [21, 10.5, 27, 5, 2.5, 0];
// El IVA de la factura puede diferir del cálculo por redondeos línea a línea.
export const TOLERANCIA_IVA = 0.1;

// Todo se compara en centavos enteros: con decimales, 0.1 + 0.2 no da 0.3.
const centavos = (v) => Math.round(Number(v) * 100);
const pesos = (c) => c / 100;

function importe(v, nombre) {
  if (v === "" || v == null) return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw falla(400, `${nombre}: importe inválido.`);
  return centavos(n);
}

export const numeroComprobante = (letra, pv, num) =>
  `${letra} ${String(pv).padStart(5, "0")}-${String(num).padStart(8, "0")}`;

/**
 * Valida y normaliza el comprobante contra la condición de IVA del proveedor.
 * Devuelve los importes en pesos, listos para guardar.
 */
export function validarComprobante(c = {}, condicionIva) {
  const letra = String(c.letra ?? "").trim().toUpperCase();
  if (!LETRAS.includes(letra)) throw falla(400, "Elegí la letra de la factura.");
  const cond = CONDICIONES_IVA.find((x) => x.codigo === Number(condicionIva));
  // Exterior no tiene letras fijas: no se controla.
  if (cond?.letras.length && !cond.letras.includes(letra)) {
    throw falla(400, `Un proveedor "${cond.nombre}" no puede hacernos factura ${letra}: corresponde ${cond.letras.join(" o ")}.`);
  }

  const pv = Number(c.puntoVenta);
  if (!Number.isInteger(pv) || pv < 1 || pv > 99999) throw falla(400, "El punto de venta va de 1 a 99999.");
  const num = Number(c.numero);
  if (!Number.isInteger(num) || num < 1 || num > 99999999) throw falla(400, "El número de factura va de 1 a 99999999.");

  // IVA por alícuota. Sólo A y M lo discriminan.
  const discrimina = letra === "A" || letra === "M";
  const alicuotas = (Array.isArray(c.alicuotas) ? c.alicuotas : [])
    .map((a) => ({ alicuota: Number(a.alicuota), neto: importe(a.neto, "Neto"), iva: a.iva === "" || a.iva == null ? null : importe(a.iva, "IVA") }))
    .filter((a) => a.neto > 0 || (a.iva ?? 0) > 0);
  if (alicuotas.length && !discrimina) throw falla(400, `La factura ${letra} no discrimina IVA: cargá el importe como no gravado.`);
  const vistas = new Set();
  for (const a of alicuotas) {
    if (!ALICUOTAS.includes(a.alicuota)) throw falla(400, `Alícuota de IVA inválida: ${a.alicuota}%.`);
    if (vistas.has(a.alicuota)) throw falla(400, `La alícuota ${a.alicuota}% está repetida.`);
    vistas.add(a.alicuota);
    const calculado = Math.round(a.neto * a.alicuota / 100);
    if (a.iva == null) a.iva = calculado;
    if (Math.abs(a.iva - calculado) > centavos(TOLERANCIA_IVA)) {
      throw falla(400, `El IVA ${a.alicuota}% no corresponde al neto: sobre $${pesos(a.neto)} da $${pesos(calculado)}.`);
    }
  }

  const percepciones = (Array.isArray(c.percepciones) ? c.percepciones : [])
    .map((p) => ({ tipo: String(p.tipo ?? "").toUpperCase(), jurisdiccion: p.jurisdiccion ? String(p.jurisdiccion) : null, importe: importe(p.importe, "Percepción") }))
    .filter((p) => p.importe > 0);
  for (const p of percepciones) {
    if (p.tipo === "IVA") {
      if (!discrimina) throw falla(400, "La percepción de IVA sólo va en facturas A o M.");
      p.jurisdiccion = null;
    } else if (p.tipo === "IIBB") {
      if (!PROVINCIAS.includes(p.jurisdiccion)) throw falla(400, "Elegí la provincia de la percepción de Ingresos Brutos.");
    } else throw falla(400, "La percepción es de IVA o de Ingresos Brutos.");
  }

  const noGravado = importe(c.noGravado, "No gravado");
  const exento = importe(c.exento, "Exento");
  const internos = importe(c.impuestosInternos, "Impuestos internos");
  const suma = alicuotas.reduce((s, a) => s + a.neto + a.iva, 0)
    + percepciones.reduce((s, p) => s + p.importe, 0) + noGravado + exento + internos;
  const total = importe(c.total, "Total");
  if (total <= 0) throw falla(400, "Falta el total de la factura.");
  if (suma !== total) {
    throw falla(400, `Los importes suman $${pesos(suma)} y el total de la factura dice $${pesos(total)}: revisá la carga.`);
  }

  return {
    letra, punto_venta: pv, numero: num, numero_completo: numeroComprobante(letra, pv, num),
    alicuotas: alicuotas.map((a) => ({ alicuota: a.alicuota, neto: pesos(a.neto), iva: pesos(a.iva) })),
    percepciones: percepciones.map((p) => ({ ...p, importe: pesos(p.importe) })),
    no_gravado: pesos(noGravado), exento: pesos(exento), impuestos_internos: pesos(internos), total: pesos(total),
  };
}

export function ensureFacturasCompra(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS facturas_compra (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      empresa_id         INTEGER NOT NULL,
      proveedor_id       INTEGER NOT NULL,
      letra              TEXT    NOT NULL,
      punto_venta        INTEGER NOT NULL,
      numero             INTEGER NOT NULL,
      fecha              TEXT,
      alicuotas          TEXT    NOT NULL DEFAULT '[]',
      percepciones       TEXT    NOT NULL DEFAULT '[]',
      no_gravado         REAL    NOT NULL DEFAULT 0,
      exento             REAL    NOT NULL DEFAULT 0,
      impuestos_internos REAL    NOT NULL DEFAULT 0,
      total              REAL    NOT NULL,
      usuario            TEXT,
      created_at         TEXT DEFAULT (datetime('now'))
    );
  `);
  // Parte 3c: notas de crédito y débito en la misma tabla. Cada tipo tiene su
  // propia numeración en ARCA, así que el tipo entra en la clave única.
  const cols = db.prepare(`PRAGMA table_info(facturas_compra)`).all().map((c) => c.name);
  if (!cols.includes("tipo")) db.exec(`ALTER TABLE facturas_compra ADD COLUMN tipo TEXT NOT NULL DEFAULT 'FC'`);
  if (!cols.includes("observaciones")) db.exec(`ALTER TABLE facturas_compra ADD COLUMN observaciones TEXT`);
  db.exec(`
    DROP INDEX IF EXISTS ux_factura_compra;
    CREATE UNIQUE INDEX IF NOT EXISTS ux_comprobante_compra
      ON facturas_compra (empresa_id, proveedor_id, tipo, letra, punto_venta, numero);
  `);
}

export const TIPOS = { FC: "Factura", NC: "Nota de crédito", ND: "Nota de débito" };

/** Nota de crédito o débito del proveedor: mismos controles fiscales que la factura. */
export function cargarNota(db, { empresaId, proveedorId, tipo, comprobante, fecha, observaciones, usuario }) {
  if (tipo !== "NC" && tipo !== "ND") throw falla(400, "Elegí nota de crédito o de débito.");
  const prov = db.prepare(`SELECT condicion_iva FROM proveedores WHERE id = ? AND empresa_id = ?`).get(Number(proveedorId), Number(empresaId));
  if (!prov) throw falla(404, "Proveedor no encontrado.");
  const dia = String(fecha ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dia)) throw falla(400, "Falta la fecha de la nota.");
  const motivo = String(observaciones ?? "").trim().slice(0, 500);
  if (!motivo) throw falla(400, "Escribí el motivo de la nota (devolución, diferencia de precio…).");
  const c = validarComprobante(comprobante ?? {}, prov.condicion_iva);
  try {
    const id = Number(db.prepare(
      `INSERT INTO facturas_compra (empresa_id, proveedor_id, tipo, letra, punto_venta, numero, fecha, alicuotas, percepciones,
         no_gravado, exento, impuestos_internos, total, observaciones, usuario, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(Number(empresaId), Number(proveedorId), tipo, c.letra, c.punto_venta, c.numero, dia,
      JSON.stringify(c.alicuotas), JSON.stringify(c.percepciones), c.no_gravado, c.exento, c.impuestos_internos,
      c.total, motivo, usuario ?? null, ahoraUtcSql()).lastInsertRowid);
    return { id, numero: c.numero_completo };
  } catch (e) {
    if (String(e?.message || "").includes("UNIQUE")) throw falla(409, `La ${TIPOS[tipo].toLowerCase()} ${c.numero_completo} ya está cargada.`);
    throw e;
  }
}

const sumarDias = (dia, n) => {
  const d = new Date(`${dia}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/**
 * Cuenta corriente con el proveedor: facturas y notas de débito suman deuda,
 * notas de crédito la bajan. Saldo positivo = le debemos.
 * shortcut: todavía sin pagos (parte 3d); el saldo es lo facturado neto de notas.
 */
export function cuentaCorriente(db, { empresaId, proveedorId }) {
  const prov = db.prepare(`SELECT id, razon_social AS razonSocial, cuit, condicion_iva AS condicionIva,
      plazo_pago_dias AS plazoPagoDias FROM proveedores WHERE id = ? AND empresa_id = ?`).get(Number(proveedorId), Number(empresaId));
  if (!prov) throw falla(404, "Proveedor no encontrado.");
  const hoy = diaAr(new Date().toISOString());
  const filas = db.prepare(`
    SELECT f.id, f.tipo, f.letra, f.punto_venta, f.numero, f.total, f.observaciones,
           COALESCE(f.fecha, date(f.created_at)) AS fecha,
           (SELECT group_concat(i.numero, ', ') FROM ingresos_mercaderia i WHERE i.factura_id = f.id) AS remitos
      FROM facturas_compra f
     WHERE f.empresa_id = ? AND f.proveedor_id = ?
     ORDER BY fecha, f.id`).all(Number(empresaId), prov.id);
  let saldo = 0;   // en centavos
  const movimientos = filas.map((f) => {
    const resta = f.tipo === "NC";
    saldo += (resta ? -1 : 1) * centavos(f.total);
    const vencimiento = !resta && prov.plazoPagoDias != null ? sumarDias(f.fecha, prov.plazoPagoDias) : null;
    return {
      id: f.id, tipo: f.tipo, tipoNombre: TIPOS[f.tipo] ?? f.tipo, fecha: f.fecha,
      numero: numeroComprobante(f.letra, f.punto_venta, f.numero), remitos: f.remitos, observaciones: f.observaciones,
      debe: resta ? 0 : f.total, haber: resta ? f.total : 0, saldo: pesos(saldo),
      vencimiento, vencido: !!vencimiento && vencimiento < hoy,
    };
  });
  return { proveedor: prov, movimientos, saldo: pesos(saldo) };
}

/** Saldo de cada proveedor de la empresa, para la lista. */
export function saldos(db, empresaId) {
  const rows = db.prepare(`
    SELECT proveedor_id AS id,
           SUM(CASE WHEN tipo = 'NC' THEN -ROUND(total * 100) ELSE ROUND(total * 100) END) AS c
      FROM facturas_compra WHERE empresa_id = ? GROUP BY proveedor_id`).all(Number(empresaId));
  return new Map(rows.map((r) => [r.id, pesos(r.c)]));
}
