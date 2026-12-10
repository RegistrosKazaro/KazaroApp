// Ficha de proveedores (parte 3a de la réplica de Flexxus).
// Es la base de lo que viene: la factura de compra (IVA y percepciones) se
// controla contra la condición de IVA del proveedor, y el pago contra su ficha.
// Cada empresa (Kazaro / Pazar) tiene sus propios proveedores.

import { ahoraUtcSql } from "./utils/fechas.js";

const falla = (status, mensaje) => Object.assign(new Error(mensaje), { status });

// Condición frente al IVA, con el código que usa ARCA. "letras" son las
// facturas que ese proveedor le puede hacer a un Responsable Inscripto.
export const CONDICIONES_IVA = [
  { codigo: 1, nombre: "IVA Responsable Inscripto", letras: ["A", "M"] },
  { codigo: 6, nombre: "Responsable Monotributo", letras: ["C"] },
  { codigo: 4, nombre: "IVA Sujeto Exento", letras: ["C"] },
  { codigo: 15, nombre: "IVA No Alcanzado", letras: ["C"] },
  { codigo: 8, nombre: "Proveedor del Exterior", letras: [] },
];

export const CONDICIONES_IIBB = ["Local", "Convenio Multilateral", "Exento", "No inscripto"];

export const PROVINCIAS = [
  "Buenos Aires", "CABA", "Catamarca", "Chaco", "Chubut", "Córdoba", "Corrientes", "Entre Ríos",
  "Formosa", "Jujuy", "La Pampa", "La Rioja", "Mendoza", "Misiones", "Neuquén", "Río Negro", "Salta",
  "San Juan", "San Luis", "Santa Cruz", "Santa Fe", "Santiago del Estero", "Tierra del Fuego", "Tucumán",
];

/** CUIT: 11 dígitos y el último es el verificador (módulo 11 con 5432765432). */
export function cuitValido(cuit) {
  const d = String(cuit ?? "").replace(/\D/g, "");
  if (d.length !== 11) return false;
  const suma = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2].reduce((s, p, i) => s + p * Number(d[i]), 0);
  const v = 11 - (suma % 11);
  if (v === 10) return false;   // ARCA no da CUIT con ese resto: cambia el prefijo
  return (v === 11 ? 0 : v) === Number(d[10]);
}

const formatoCuit = (d) => `${d.slice(0, 2)}-${d.slice(2, 10)}-${d.slice(10)}`;

export function ensureProveedores(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS proveedores (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      empresa_id       INTEGER NOT NULL,
      razon_social     TEXT    NOT NULL,
      nombre_fantasia  TEXT,
      cuit             TEXT    NOT NULL,
      condicion_iva    INTEGER NOT NULL,
      iibb_condicion   TEXT,
      iibb_numero      TEXT,
      domicilio        TEXT,
      localidad        TEXT,
      provincia        TEXT,
      codigo_postal    TEXT,
      telefono         TEXT,
      email            TEXT,
      contacto         TEXT,
      plazo_pago_dias  INTEGER,
      observaciones    TEXT,
      activo           INTEGER NOT NULL DEFAULT 1,
      creado_por       TEXT,
      creado_at        TEXT,
      modificado_por   TEXT,
      modificado_at    TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_proveedor_cuit ON proveedores (empresa_id, cuit);
  `);
}

// Valida y ordena lo que llega del formulario. Todo lo de la ficha pasa por acá.
function leerDatos(body = {}) {
  const txt = (v, max = 200) => String(v ?? "").trim().replace(/\s+/g, " ").slice(0, max) || null;
  const razon = txt(body.razonSocial);
  if (!razon) throw falla(400, "Falta la razón social.");

  const cuit = String(body.cuit ?? "").replace(/\D/g, "");
  if (!cuitValido(cuit)) throw falla(400, "El CUIT no es válido: revisá los 11 números.");

  const iva = Number(body.condicionIva);
  if (!CONDICIONES_IVA.some((c) => c.codigo === iva)) throw falla(400, "Elegí la condición frente al IVA.");

  const iibb = txt(body.iibbCondicion);
  if (iibb && !CONDICIONES_IIBB.includes(iibb)) throw falla(400, "Condición de Ingresos Brutos inválida.");
  const provincia = txt(body.provincia);
  if (provincia && !PROVINCIAS.includes(provincia)) throw falla(400, "Provincia inválida.");

  const email = txt(body.email);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw falla(400, "El mail no es válido.");

  const plazoTxt = String(body.plazoPagoDias ?? "").trim();
  const plazo = plazoTxt === "" ? null : Number(plazoTxt);
  if (plazo != null && (!Number.isInteger(plazo) || plazo < 0 || plazo > 365)) {
    throw falla(400, "El plazo de pago va en días (de 0 a 365).");
  }

  return {
    razon_social: razon, nombre_fantasia: txt(body.nombreFantasia), cuit: formatoCuit(cuit),
    condicion_iva: iva, iibb_condicion: iibb, iibb_numero: txt(body.iibbNumero, 40),
    domicilio: txt(body.domicilio), localidad: txt(body.localidad, 100), provincia,
    codigo_postal: txt(body.codigoPostal, 10), telefono: txt(body.telefono, 60), email,
    contacto: txt(body.contacto, 100), plazo_pago_dias: plazo, observaciones: txt(body.observaciones, 1000),
  };
}

const COLUMNAS = `id, razon_social AS razonSocial, nombre_fantasia AS nombreFantasia, cuit,
  condicion_iva AS condicionIva, iibb_condicion AS iibbCondicion, iibb_numero AS iibbNumero,
  domicilio, localidad, provincia, codigo_postal AS codigoPostal, telefono, email, contacto,
  plazo_pago_dias AS plazoPagoDias, observaciones, activo`;

export function listar(db, empresaId) {
  return db.prepare(`SELECT ${COLUMNAS} FROM proveedores WHERE empresa_id = ?
    ORDER BY activo DESC, razon_social COLLATE NOCASE`).all(Number(empresaId));
}

function cuitRepetido(e) {
  if (String(e?.message || "").includes("UNIQUE")) throw falla(409, "Ya hay un proveedor con ese CUIT.");
  throw e;
}

export function crear(db, { empresaId, datos, usuario }) {
  const d = leerDatos(datos);
  const cols = Object.keys(d);
  try {
    const id = Number(db.prepare(`INSERT INTO proveedores (empresa_id, ${cols.join(", ")}, creado_por, creado_at)
      VALUES (?, ${cols.map(() => "?").join(", ")}, ?, ?)`)
      .run(Number(empresaId), ...Object.values(d), usuario ?? null, ahoraUtcSql()).lastInsertRowid);
    return { id };
  } catch (e) { return cuitRepetido(e); }
}

export function editar(db, { empresaId, id, datos, usuario }) {
  const d = leerDatos(datos);
  d.activo = datos?.activo === false || datos?.activo === 0 ? 0 : 1;
  try {
    const r = db.prepare(`UPDATE proveedores SET ${Object.keys(d).map((c) => `${c} = ?`).join(", ")},
      modificado_por = ?, modificado_at = ? WHERE id = ? AND empresa_id = ?`)
      .run(...Object.values(d), usuario ?? null, ahoraUtcSql(), Number(id), Number(empresaId));
    if (!r.changes) throw falla(404, "Proveedor no encontrado.");
    return { id: Number(id) };
  } catch (e) { return cuitRepetido(e); }
}
