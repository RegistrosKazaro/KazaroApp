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
  ensurePagosProveedor(db);
}

export const TIPOS = { FC: "Factura", NC: "Nota de crédito", ND: "Nota de débito" };

/**
 * Comprobante del proveedor que no viene con un remito: nota de crédito/débito,
 * o factura sin remito (servicio, flete, reparación). Mismos controles fiscales
 * que la factura de Ingresos; no mueve stock. Una factura de mercadería va por
 * Ingresos, que es donde sube el stock.
 */
export function cargarNota(db, { empresaId, proveedorId, tipo, comprobante, fecha, observaciones, usuario }) {
  if (!TIPOS[tipo]) throw falla(400, "Elegí el tipo de comprobante.");
  const esFactura = tipo === "FC";
  const prov = db.prepare(`SELECT condicion_iva FROM proveedores WHERE id = ? AND empresa_id = ?`).get(Number(proveedorId), Number(empresaId));
  if (!prov) throw falla(404, "Proveedor no encontrado.");
  const dia = String(fecha ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dia)) throw falla(400, `Falta la fecha de la ${esFactura ? "factura" : "nota"}.`);
  const motivo = String(observaciones ?? "").trim().slice(0, 500);
  if (!motivo) {
    throw falla(400, esFactura ? "Escribí el concepto de la factura (flete, servicio de…)." : "Escribí el motivo de la nota (devolución, diferencia de precio…).");
  }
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

/* ===== Parte 3d: pagos a proveedores (órdenes de pago) =====
   shortcut: sin retenciones; si el contador confirma que Kazaro o Pazar son
   agentes de retención, se suman acá (IIBB / Ganancias) con su certificado. */
export function ensurePagosProveedor(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pagos_proveedor (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      empresa_id       INTEGER NOT NULL,
      proveedor_id     INTEGER NOT NULL,
      numero           INTEGER NOT NULL,
      fecha            TEXT    NOT NULL,
      total            REAL    NOT NULL,
      medios           TEXT    NOT NULL DEFAULT '[]',
      observaciones    TEXT,
      usuario          TEXT,
      created_at       TEXT DEFAULT (datetime('now')),
      anulado_at       TEXT,
      anulado_por      TEXT,
      motivo_anulacion TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_pago_proveedor_numero ON pagos_proveedor (empresa_id, numero);
    CREATE TABLE IF NOT EXISTS pago_imputaciones (
      pago_id    INTEGER NOT NULL,
      factura_id INTEGER NOT NULL,
      importe    REAL    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ix_pago_imputaciones_factura ON pago_imputaciones (factura_id);
  `);
}

export const MEDIOS_PAGO = { transferencia: "Transferencia", cheque: "Cheque", echeq: "E-cheq", efectivo: "Efectivo" };
const DIA = /^\d{4}-\d{2}-\d{2}$/;
const texto = (v, max = 80) => String(v ?? "").trim().slice(0, max);
export const numeroPago = (n) => `OP ${String(n).padStart(8, "0")}`;

/** Lo ya pagado de cada factura / ND del proveedor, en centavos (sin pagos anulados). */
function imputadoPorFactura(db, empresaId, proveedorId) {
  const rows = db.prepare(`
    SELECT i.factura_id AS id, SUM(ROUND(i.importe * 100)) AS c
      FROM pago_imputaciones i JOIN pagos_proveedor p ON p.id = i.pago_id
     WHERE p.empresa_id = ? AND p.proveedor_id = ? AND p.anulado_at IS NULL
     GROUP BY i.factura_id`).all(Number(empresaId), Number(proveedorId));
  return new Map(rows.map((r) => [r.id, r.c]));
}

function validarMedio(m, i) {
  const medio = String(m?.medio ?? "");
  const n = `Medio ${i + 1}`;
  if (!MEDIOS_PAGO[medio]) throw falla(400, `${n}: elegí transferencia, cheque, e-cheq o efectivo.`);
  const imp = importe(m.importe, n);
  if (imp <= 0) throw falla(400, `${n}: falta el importe.`);
  const out = { medio, importe: pesos(imp), banco: texto(m.banco) || null, numero: texto(m.numero, 40) || null, fechaCobro: null };
  if (medio === "transferencia" && !out.numero) throw falla(400, `${n}: falta el número de operación de la transferencia.`);
  if (medio === "cheque" || medio === "echeq") {
    if (!out.numero || !out.banco) throw falla(400, `${n}: el ${MEDIOS_PAGO[medio].toLowerCase()} necesita número y banco.`);
    const fc = texto(m.fechaCobro, 10);
    if (!DIA.test(fc)) throw falla(400, `${n}: falta la fecha de cobro del ${MEDIOS_PAGO[medio].toLowerCase()}.`);
    out.fechaCobro = fc;
  }
  return { ...out, cent: imp };
}

/**
 * Registra un pago al proveedor. Puede combinar varios medios y se imputa a las
 * facturas / ND que se elijan; lo que sobra queda "a cuenta" (baja el saldo igual).
 */
export function registrarPago(db, { empresaId, proveedorId, fecha, medios, imputaciones, observaciones, usuario }) {
  const prov = db.prepare(`SELECT id FROM proveedores WHERE id = ? AND empresa_id = ?`).get(Number(proveedorId), Number(empresaId));
  if (!prov) throw falla(404, "Proveedor no encontrado.");
  const dia = texto(fecha, 10);
  if (!DIA.test(dia)) throw falla(400, "Falta la fecha del pago.");
  if (!Array.isArray(medios) || !medios.length) throw falla(400, "Cargá al menos un medio de pago.");
  const ms = medios.map(validarMedio);
  const total = ms.reduce((t, m) => t + m.cent, 0);

  const pagado = imputadoPorFactura(db, empresaId, prov.id);
  const vistas = new Set();
  const imps = (Array.isArray(imputaciones) ? imputaciones : []).map((x) => ({ facturaId: Number(x?.facturaId), cent: importe(x?.importe, "Imputación") }))
    .filter((x) => x.cent > 0);
  for (const x of imps) {
    const f = db.prepare(`SELECT tipo, letra, punto_venta, numero, total FROM facturas_compra WHERE id = ? AND empresa_id = ? AND proveedor_id = ?`)
      .get(x.facturaId, Number(empresaId), prov.id);
    if (!f || f.tipo === "NC") throw falla(400, "Sólo se pueden pagar facturas y notas de débito de este proveedor.");
    if (vistas.has(x.facturaId)) throw falla(400, "Elegiste dos veces el mismo comprobante.");
    vistas.add(x.facturaId);
    const pendiente = centavos(f.total) - (pagado.get(x.facturaId) ?? 0);
    if (x.cent > pendiente) {
      throw falla(400, `De ${numeroComprobante(f.letra, f.punto_venta, f.numero)} quedan $${pesos(pendiente)} por pagar.`);
    }
  }
  if (imps.reduce((t, x) => t + x.cent, 0) > total) throw falla(400, "Lo imputado a comprobantes supera el total del pago.");

  return db.transaction(() => {
    const numero = Number(db.prepare(`SELECT COALESCE(MAX(numero), 0) + 1 AS n FROM pagos_proveedor WHERE empresa_id = ?`).get(Number(empresaId)).n);
    const id = Number(db.prepare(
      `INSERT INTO pagos_proveedor (empresa_id, proveedor_id, numero, fecha, total, medios, observaciones, usuario, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(Number(empresaId), prov.id, numero, dia, pesos(total), JSON.stringify(ms.map(({ cent, ...m }) => m)),
      texto(observaciones, 500) || null, usuario ?? null, ahoraUtcSql()).lastInsertRowid);
    const ins = db.prepare(`INSERT INTO pago_imputaciones (pago_id, factura_id, importe) VALUES (?, ?, ?)`);
    for (const x of imps) ins.run(id, x.facturaId, pesos(x.cent));
    return { id, numero: numeroPago(numero), total: pesos(total) };
  })();
}

/** Anula un pago cargado por error: no se borra, queda con quién, cuándo y por qué. */
export function anularPago(db, { empresaId, proveedorId, pagoId, motivo, usuario }) {
  const p = db.prepare(`SELECT id, numero, anulado_at FROM pagos_proveedor WHERE id = ? AND empresa_id = ? AND proveedor_id = ?`)
    .get(Number(pagoId), Number(empresaId), Number(proveedorId));
  if (!p) throw falla(404, "Pago no encontrado.");
  if (p.anulado_at) throw falla(409, "Ese pago ya está anulado.");
  const m = texto(motivo, 300);
  if (!m) throw falla(400, "Escribí por qué se anula el pago.");
  db.prepare(`UPDATE pagos_proveedor SET anulado_at = ?, anulado_por = ?, motivo_anulacion = ? WHERE id = ?`)
    .run(ahoraUtcSql(), usuario ?? null, m, p.id);
  return { id: p.id, numero: numeroPago(p.numero) };
}

/** Todo lo que va impreso en la orden de pago: proveedor, comprobantes que cancela y medios. */
export function detallePago(db, { empresaId, proveedorId, pagoId }) {
  const p = db.prepare(`SELECT * FROM pagos_proveedor WHERE id = ? AND empresa_id = ? AND proveedor_id = ?`)
    .get(Number(pagoId), Number(empresaId), Number(proveedorId));
  if (!p) throw falla(404, "Pago no encontrado.");
  const prov = db.prepare(`SELECT razon_social AS razonSocial, cuit, condicion_iva AS condicionIva FROM proveedores WHERE id = ?`).get(p.proveedor_id);
  const empresa = db.prepare(`SELECT nombre FROM Empresas WHERE EmpresaID = ?`).get(Number(empresaId))?.nombre ?? "";
  const imputaciones = db.prepare(`
    SELECT f.tipo, f.letra, f.punto_venta, f.numero, f.fecha, f.total, i.importe
      FROM pago_imputaciones i JOIN facturas_compra f ON f.id = i.factura_id
     WHERE i.pago_id = ? ORDER BY f.fecha, f.id`).all(p.id)
    .map((x) => ({ tipoNombre: TIPOS[x.tipo] ?? x.tipo, numero: numeroComprobante(x.letra, x.punto_venta, x.numero),
      fecha: x.fecha, total: x.total, importe: x.importe }));
  let medios = [];
  try { medios = JSON.parse(p.medios || "[]"); } catch { /* medios ilegibles: la orden sale sin el detalle */ }
  const imputado = imputaciones.reduce((t, x) => t + centavos(x.importe), 0);
  return {
    empresa, proveedor: { ...prov, condicionNombre: CONDICIONES_IVA.find((c) => c.codigo === Number(prov?.condicionIva))?.nombre ?? "" },
    numero: numeroPago(p.numero), fecha: p.fecha, total: p.total, observaciones: p.observaciones, usuario: p.usuario,
    anulado: p.anulado_at ? { motivo: p.motivo_anulacion, por: p.anulado_por } : null,
    imputaciones, aCuenta: pesos(centavos(p.total) - imputado),
    medios: medios.map((m) => ({ ...m, medioNombre: MEDIOS_PAGO[m.medio] ?? m.medio })),
  };
}

const textoMedios = (json) => {
  try {
    return JSON.parse(json || "[]").map((m) => [MEDIOS_PAGO[m.medio] ?? m.medio, m.banco, m.numero && `N° ${m.numero}`,
      m.fechaCobro && `cobro ${m.fechaCobro}`].filter(Boolean).join(" ")).join(" · ");
  } catch { return ""; }
};

/**
 * Cuenta corriente con el proveedor: facturas y notas de débito suman deuda,
 * notas de crédito y pagos la bajan. Saldo positivo = le debemos.
 * Cada factura / ND dice cuánto le falta pagar; vencida = vence antes de hoy y no está paga.
 * shortcut: la NC baja el saldo pero no se aplica a una factura puntual; una factura
 * compensada sólo con NC sigue figurando con pendiente.
 */
export function cuentaCorriente(db, { empresaId, proveedorId }) {
  const prov = db.prepare(`SELECT id, razon_social AS razonSocial, cuit, condicion_iva AS condicionIva,
      plazo_pago_dias AS plazoPagoDias FROM proveedores WHERE id = ? AND empresa_id = ?`).get(Number(proveedorId), Number(empresaId));
  if (!prov) throw falla(404, "Proveedor no encontrado.");
  const hoy = diaAr(new Date().toISOString());
  const pagado = imputadoPorFactura(db, empresaId, prov.id);
  const comprobantes = db.prepare(`
    SELECT f.id, f.tipo, f.letra, f.punto_venta, f.numero, f.total, f.observaciones,
           COALESCE(f.fecha, date(f.created_at)) AS fecha,
           (SELECT group_concat(i.numero, ', ') FROM ingresos_mercaderia i WHERE i.factura_id = f.id) AS remitos
      FROM facturas_compra f
     WHERE f.empresa_id = ? AND f.proveedor_id = ?`).all(Number(empresaId), prov.id)
    .map((f) => {
      const resta = f.tipo === "NC";
      const vencimiento = !resta && prov.plazoPagoDias != null ? sumarDias(f.fecha, prov.plazoPagoDias) : null;
      const pendiente = resta ? 0 : centavos(f.total) - (pagado.get(f.id) ?? 0);
      return {
        orden: 0, cent: (resta ? -1 : 1) * centavos(f.total),
        id: f.id, tipo: f.tipo, tipoNombre: TIPOS[f.tipo] ?? f.tipo, fecha: f.fecha,
        numero: numeroComprobante(f.letra, f.punto_venta, f.numero), remitos: f.remitos, observaciones: f.observaciones,
        debe: resta ? 0 : f.total, haber: resta ? f.total : 0,
        vencimiento, pendiente: resta ? null : pesos(pendiente), vencido: !!vencimiento && vencimiento < hoy && pendiente > 0,
      };
    });
  const pagos = db.prepare(`
    SELECT p.id, p.numero, p.fecha, p.total, p.medios, p.observaciones,
           (SELECT group_concat(f.letra || ' ' || substr('00000' || f.punto_venta, -5) || '-' || substr('00000000' || f.numero, -8), ', ')
              FROM pago_imputaciones i JOIN facturas_compra f ON f.id = i.factura_id WHERE i.pago_id = p.id) AS aplicado
      FROM pagos_proveedor p
     WHERE p.empresa_id = ? AND p.proveedor_id = ? AND p.anulado_at IS NULL`).all(Number(empresaId), prov.id)
    .map((p) => ({
      orden: 1, cent: -centavos(p.total),
      id: p.id, tipo: "OP", tipoNombre: "Orden de pago", fecha: p.fecha, numero: numeroPago(p.numero),
      medios: textoMedios(p.medios), aplicado: p.aplicado, observaciones: p.observaciones,
      debe: 0, haber: p.total, vencimiento: null, pendiente: null, vencido: false,
    }));
  let saldo = 0;   // en centavos
  const movimientos = [...comprobantes, ...pagos]
    .sort((a, b) => a.fecha.localeCompare(b.fecha) || a.orden - b.orden || a.id - b.id)
    .map(({ orden, cent, ...m }) => { saldo += cent; return { ...m, saldo: pesos(saldo) }; });
  return { proveedor: prov, movimientos, saldo: pesos(saldo), medios: MEDIOS_PAGO };
}

/** Saldo de cada proveedor de la empresa (comprobantes menos pagos), para la lista. */
export function saldos(db, empresaId) {
  const rows = db.prepare(`
    SELECT id, SUM(c) AS c FROM (
      SELECT proveedor_id AS id, CASE WHEN tipo = 'NC' THEN -ROUND(total * 100) ELSE ROUND(total * 100) END AS c
        FROM facturas_compra WHERE empresa_id = ?
      UNION ALL
      SELECT proveedor_id, -ROUND(total * 100) FROM pagos_proveedor WHERE empresa_id = ? AND anulado_at IS NULL
    ) GROUP BY id`).all(Number(empresaId), Number(empresaId));
  return new Map(rows.map((r) => [r.id, pesos(r.c)]));
}

/* ===== Parte 3e: libro IVA compras ===== */
// Códigos de comprobante de ARCA, como los pide el Libro IVA Digital.
export const CODIGOS_ARCA = {
  A: { FC: 1, ND: 2, NC: 3 }, B: { FC: 6, ND: 7, NC: 8 }, C: { FC: 11, ND: 12, NC: 13 },
  E: { FC: 19, ND: 20, NC: 21 }, M: { FC: 51, ND: 52, NC: 53 },
};

/**
 * Libro IVA compras de un mes (por fecha del comprobante). Las notas de crédito
 * van en negativo, así los totales son el crédito fiscal neto del período.
 */
export function libroIvaCompras(db, { empresaId, periodo }) {
  const mes = String(periodo ?? "").trim();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mes)) throw falla(400, "Elegí el mes (aaaa-mm).");
  const rows = db.prepare(`
    SELECT f.*, COALESCE(f.fecha, date(f.created_at)) AS dia, p.razon_social, p.cuit, p.condicion_iva
      FROM facturas_compra f JOIN proveedores p ON p.id = f.proveedor_id
     WHERE f.empresa_id = ? AND substr(COALESCE(f.fecha, date(f.created_at)), 1, 7) = ?
     ORDER BY dia, f.id`).all(Number(empresaId), mes);

  const tot = { noGravado: 0, exento: 0, percIva: 0, percIibb: 0, internos: 0, total: 0 };
  const porAlicuota = new Map();   // alícuota → { neto, iva } en centavos
  const leer = (json) => { try { return JSON.parse(json || "[]"); } catch { return []; } };
  const filas = rows.map((f) => {
    const s = f.tipo === "NC" ? -1 : 1;
    const c = (v) => s * centavos(v || 0);
    const netos = {}, ivas = {};
    for (const a of leer(f.alicuotas)) {
      netos[a.alicuota] = pesos(c(a.neto)); ivas[a.alicuota] = pesos(c(a.iva));
      const acc = porAlicuota.get(a.alicuota) ?? { neto: 0, iva: 0 };
      acc.neto += c(a.neto); acc.iva += c(a.iva);
      porAlicuota.set(a.alicuota, acc);
    }
    const perc = leer(f.percepciones);
    const percIva = perc.filter((p) => p.tipo === "IVA").reduce((t, p) => t + c(p.importe), 0);
    const percIibb = perc.filter((p) => p.tipo === "IIBB").reduce((t, p) => t + c(p.importe), 0);
    const fila = { noGravado: c(f.no_gravado), exento: c(f.exento), percIva, percIibb, internos: c(f.impuestos_internos), total: c(f.total) };
    for (const k of Object.keys(tot)) tot[k] += fila[k];
    return {
      id: f.id, fecha: f.dia, tipo: f.tipo, tipoNombre: TIPOS[f.tipo] ?? f.tipo, codigoArca: CODIGOS_ARCA[f.letra]?.[f.tipo] ?? null,
      numero: numeroComprobante(f.letra, f.punto_venta, f.numero), cuit: f.cuit, razonSocial: f.razon_social,
      condicionIva: CONDICIONES_IVA.find((x) => x.codigo === Number(f.condicion_iva))?.nombre ?? null,
      netos, ivas,
      jurisdiccionesIibb: [...new Set(perc.filter((p) => p.tipo === "IIBB").map((p) => p.jurisdiccion))].join(", ") || null,
      ...Object.fromEntries(Object.entries(fila).map(([k, v]) => [k, pesos(v)])),
    };
  });
  const alicuotas = [...porAlicuota.keys()].sort((a, b) => b - a);
  return {
    periodo: mes, filas, alicuotas,
    resumen: alicuotas.map((a) => ({ alicuota: a, neto: pesos(porAlicuota.get(a).neto), iva: pesos(porAlicuota.get(a).iva) })),
    totales: {
      ...Object.fromEntries(Object.entries(tot).map(([k, v]) => [k, pesos(v)])),
      neto: pesos([...porAlicuota.values()].reduce((t, x) => t + x.neto, 0)),
      iva: pesos([...porAlicuota.values()].reduce((t, x) => t + x.iva, 0)),
    },
  };
}
