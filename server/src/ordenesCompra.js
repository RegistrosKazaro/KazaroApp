// Órdenes de compra (parte 4 de la réplica de Flexxus).
// Compras le pide al proveedor qué y cuánto; el depósito, al cargar el remito,
// elige la orden y así se ve qué llegó y qué falta. El stock no cambia acá:
// sigue subiendo sólo al conciliar la factura (ver ingresos.js).

import { ahoraUtcSql } from "./utils/fechas.js";

const falla = (status, mensaje) => Object.assign(new Error(mensaje), { status });
const texto = (v, max = 500) => String(v ?? "").trim().replace(/\s+/g, " ").slice(0, max);
const DIA = /^\d{4}-\d{2}-\d{2}$/;
export const numeroOrden = (n) => `OC ${String(n).padStart(8, "0")}`;

export function ensureOrdenesCompra(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ordenes_compra (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      empresa_id       INTEGER NOT NULL,
      proveedor_id     INTEGER NOT NULL,
      numero           INTEGER NOT NULL,
      fecha            TEXT    NOT NULL,
      entrega_estimada TEXT,
      observaciones    TEXT,
      estado           TEXT    NOT NULL DEFAULT 'abierta',
      usuario          TEXT,
      created_at       TEXT DEFAULT (datetime('now')),
      cerrada_at       TEXT,
      cerrada_por      TEXT,
      motivo_cierre    TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_orden_compra_numero ON ordenes_compra (empresa_id, numero);
    CREATE TABLE IF NOT EXISTS orden_compra_items (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      orden_id        INTEGER NOT NULL,
      producto_id     INTEGER NOT NULL,
      cantidad        REAL    NOT NULL,
      precio_unitario REAL
    );
    CREATE INDEX IF NOT EXISTS ix_orden_compra_items ON orden_compra_items (orden_id);
  `);
  const cols = db.prepare(`PRAGMA table_info(ingresos_mercaderia)`).all().map((c) => c.name);
  if (cols.length && !cols.includes("orden_compra_id")) db.exec(`ALTER TABLE ingresos_mercaderia ADD COLUMN orden_compra_id INTEGER`);
}

export function crearOrden(db, { empresaId, proveedorId, fecha, entregaEstimada, observaciones, items, usuario }) {
  const prov = db.prepare(`SELECT id FROM proveedores WHERE id = ? AND empresa_id = ? AND activo = 1`).get(Number(proveedorId), Number(empresaId));
  if (!prov) throw falla(400, "Elegí un proveedor activo.");
  const dia = texto(fecha, 10);
  if (!DIA.test(dia)) throw falla(400, "Falta la fecha de la orden.");
  const entrega = texto(entregaEstimada, 10) || null;
  if (entrega && (!DIA.test(entrega) || entrega < dia)) throw falla(400, "La entrega estimada no puede ser antes de la orden.");
  if (!Array.isArray(items) || !items.length) throw falla(400, "La orden no tiene insumos.");
  const vistos = new Set();
  const lineas = items.map((it) => {
    const productoId = Number(it?.productoId);
    const cantidad = Number(it?.cantidad);
    if (!Number.isFinite(cantidad) || cantidad <= 0) throw falla(400, "Cada insumo necesita una cantidad mayor a cero.");
    const p = db.prepare(`SELECT ProductID AS id, ProductName AS nombre FROM Productos WHERE ProductID = ? AND empresa_id = ?`).get(productoId, Number(empresaId));
    if (!p) throw falla(400, `El insumo ${productoId} no existe en esta empresa.`);
    if (vistos.has(p.id)) throw falla(400, `${p.nombre} está dos veces en la orden.`);
    vistos.add(p.id);
    let precio = null;
    if (it.precioUnitario !== "" && it.precioUnitario != null) {
      precio = Number(it.precioUnitario);
      if (!Number.isFinite(precio) || precio < 0) throw falla(400, `Precio inválido para ${p.nombre}.`);
    }
    return { productoId: p.id, cantidad, precio };
  });

  return db.transaction(() => {
    const numero = Number(db.prepare(`SELECT COALESCE(MAX(numero), 0) + 1 AS n FROM ordenes_compra WHERE empresa_id = ?`).get(Number(empresaId)).n);
    const id = Number(db.prepare(
      `INSERT INTO ordenes_compra (empresa_id, proveedor_id, numero, fecha, entrega_estimada, observaciones, usuario, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(Number(empresaId), prov.id, numero, dia, entrega, texto(observaciones) || null, usuario ?? null, ahoraUtcSql()).lastInsertRowid);
    const ins = db.prepare(`INSERT INTO orden_compra_items (orden_id, producto_id, cantidad, precio_unitario) VALUES (?, ?, ?, ?)`);
    for (const l of lineas) ins.run(id, l.productoId, l.cantidad, l.precio);
    return { id, numero: numeroOrden(numero) };
  })();
}

/** Ítems de la orden con lo recibido en los remitos que la eligieron. */
function itemsDe(db, ordenId) {
  return db.prepare(`
    SELECT o.producto_id AS productoId, p.ProductName AS nombre, p.Code AS codigo, o.cantidad, o.precio_unitario AS precioUnitario,
           COALESCE((SELECT SUM(t.cantidad) FROM ingreso_items t JOIN ingresos_mercaderia i ON i.id = t.ingreso_id
                      WHERE i.orden_compra_id = o.orden_id AND t.producto_id = o.producto_id), 0) AS recibido
      FROM orden_compra_items o JOIN Productos p ON p.ProductID = o.producto_id
     WHERE o.orden_id = ?
     ORDER BY p.ProductName COLLATE NOCASE`).all(ordenId)
    .map((x) => ({ ...x, pendiente: Math.max(0, x.cantidad - x.recibido) }));
}

const entregaDe = (items) => {
  const pedido = items.reduce((t, x) => t + x.cantidad, 0);
  const recibido = items.reduce((t, x) => t + Math.min(x.recibido, x.cantidad), 0);
  return recibido <= 0 ? "pendiente" : recibido >= pedido ? "completa" : "parcial";
};

function armar(db, o) {
  const items = itemsDe(db, o.id);
  const conPrecio = items.filter((x) => x.precioUnitario != null);
  return {
    id: o.id, numero: numeroOrden(o.numero), fecha: o.fecha, entregaEstimada: o.entrega_estimada,
    observaciones: o.observaciones, estado: o.estado, usuario: o.usuario, motivoCierre: o.motivo_cierre,
    proveedorId: o.proveedor_id, proveedor: o.razon_social, cuit: o.cuit,
    items, entrega: entregaDe(items),
    totalEstimado: conPrecio.length ? Math.round(conPrecio.reduce((t, x) => t + x.cantidad * x.precioUnitario, 0) * 100) / 100 : null,
  };
}

const SELECT_ORDEN = `SELECT o.*, p.razon_social, p.cuit FROM ordenes_compra o JOIN proveedores p ON p.id = o.proveedor_id`;

export function listarOrdenes(db, { empresaId, estado, proveedorId }) {
  const filtros = ["o.empresa_id = @empresaId"];
  if (estado) filtros.push("o.estado = @estado");
  if (proveedorId) filtros.push("o.proveedor_id = @proveedorId");
  return db.prepare(`${SELECT_ORDEN} WHERE ${filtros.join(" AND ")} ORDER BY o.numero DESC LIMIT 300`)
    .all({ empresaId: Number(empresaId), estado: estado || null, proveedorId: Number(proveedorId) || null })
    .map((o) => armar(db, o));
}

export function detalleOrden(db, { empresaId, ordenId }) {
  const o = db.prepare(`${SELECT_ORDEN} WHERE o.id = ? AND o.empresa_id = ?`).get(Number(ordenId), Number(empresaId));
  if (!o) throw falla(404, "Orden de compra no encontrada.");
  const d = armar(db, o);
  d.remitos = db.prepare(`SELECT id, numero, fecha, estado FROM ingresos_mercaderia WHERE orden_compra_id = ? ORDER BY fecha, id`).all(o.id);
  return d;
}

/**
 * Anular: la orden no va más y no llegó nada. Cerrar: llegó una parte y no se
 * espera el resto. En los dos casos queda quién, cuándo y por qué.
 */
export function terminarOrden(db, { empresaId, ordenId, accion, motivo, usuario }) {
  const o = db.prepare(`SELECT id, numero, estado FROM ordenes_compra WHERE id = ? AND empresa_id = ?`).get(Number(ordenId), Number(empresaId));
  if (!o) throw falla(404, "Orden de compra no encontrada.");
  if (o.estado !== "abierta") throw falla(409, `La orden ya está ${o.estado}.`);
  if (accion !== "anular" && accion !== "cerrar") throw falla(400, "Acción inválida.");
  const m = texto(motivo, 300);
  if (!m) throw falla(400, accion === "anular" ? "Escribí por qué se anula." : "Escribí por qué se cierra sin recibir todo.");
  const remitos = db.prepare(`SELECT COUNT(*) AS n FROM ingresos_mercaderia WHERE orden_compra_id = ?`).get(o.id).n;
  if (accion === "anular" && remitos) throw falla(409, "Ya llegó mercadería de esta orden: cerrala en vez de anularla.");
  db.prepare(`UPDATE ordenes_compra SET estado = ?, cerrada_at = ?, cerrada_por = ?, motivo_cierre = ? WHERE id = ?`)
    .run(accion === "anular" ? "anulada" : "cerrada", ahoraUtcSql(), usuario ?? null, m, o.id);
  return { id: o.id, numero: numeroOrden(o.numero) };
}

/** Lo usa crearRemito: la orden tiene que ser del mismo proveedor, estar abierta y pedir esos insumos. */
export function validarRemitoContraOrden(db, { empresaId, ordenId, proveedorId, productoIds }) {
  const o = db.prepare(`SELECT id, numero, proveedor_id, estado FROM ordenes_compra WHERE id = ? AND empresa_id = ?`).get(Number(ordenId), Number(empresaId));
  if (!o) throw falla(400, "Esa orden de compra no existe.");
  if (o.estado !== "abierta") throw falla(400, `La orden ${numeroOrden(o.numero)} está ${o.estado}.`);
  if (o.proveedor_id !== Number(proveedorId)) throw falla(400, `La orden ${numeroOrden(o.numero)} es de otro proveedor.`);
  const pedidos = new Set(db.prepare(`SELECT producto_id FROM orden_compra_items WHERE orden_id = ?`).all(o.id).map((r) => r.producto_id));
  const fuera = productoIds.filter((id) => !pedidos.has(id));
  if (fuera.length) {
    const nombres = fuera.map((id) => db.prepare(`SELECT ProductName AS n FROM Productos WHERE ProductID = ?`).get(id)?.n ?? id);
    throw falla(400, `No están en la orden ${numeroOrden(o.numero)}: ${nombres.join(", ")}. Sacalos o cargalos en otro remito.`);
  }
  return o.id;
}
