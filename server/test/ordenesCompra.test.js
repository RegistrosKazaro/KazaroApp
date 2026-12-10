// Órdenes de compra (parte 4): el remito elige la orden y se ve qué llegó y qué falta.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = path.join(os.tmpdir(), `kz_ordenes_${Date.now()}.db`);
const origen = path.resolve(import.meta.dirname, "../Kazaro.db");
const op = { skip: !fs.existsSync(origen) };
let db, ing, prov, oc;

before(async () => {
  if (op.skip) return;
  fs.copyFileSync(origen, tmp);
  process.env.DB_PATH = tmp;
  ({ db } = await import("../src/db.js"));
  ing = await import("../src/ingresos.js");
  prov = await import("../src/proveedores.js");
  oc = await import("../src/ordenesCompra.js");
});
after(() => {
  try { db?.close(); } catch {}
  for (const e of ["", "-wal", "-shm"]) { try { fs.unlinkSync(tmp + e); } catch {} }
});

const producto = (nombre) => Number(db.prepare(`INSERT INTO Productos (ProductName, Precio, Stock, empresa_id, is_active, Code) VALUES (?, 1, 10, 1, 1, ?)`)
  .run(nombre, `OC${Math.random().toString(36).slice(2, 12)}`).lastInsertRowid);

test("orden de compra: el remito la cumple en partes, no acepta insumos de afuera y el stock no cambia", op, () => {
  const { id: proveedorId } = prov.crear(db, { empresaId: 1, datos: { razonSocial: "Orden Test SA", cuit: "30123456781", condicionIva: 1 } });
  const { id: otroProv } = prov.crear(db, { empresaId: 1, datos: { razonSocial: "Otro Prov SA", cuit: "20123456786", condicionIva: 6 } });
  const lavandina = producto("OC Lavandina"), detergente = producto("OC Detergente"), extra = producto("OC Extra");
  const stock = (id) => Number(db.prepare(`SELECT Stock FROM Productos WHERE ProductID = ?`).get(id).Stock);
  const crear = (extraDatos = {}) => oc.crearOrden(db, { empresaId: 1, proveedorId, fecha: "2026-12-10", usuario: "test",
    items: [{ productoId: lavandina, cantidad: 100, precioUnitario: 50 }, { productoId: detergente, cantidad: 20 }], ...extraDatos });

  assert.throws(() => crear({ items: [] }), /no tiene insumos/);
  assert.throws(() => crear({ items: [{ productoId: lavandina, cantidad: 1 }, { productoId: lavandina, cantidad: 2 }] }), /dos veces/);
  assert.throws(() => crear({ entregaEstimada: "2026-12-01" }), /antes de la orden/);
  assert.throws(() => oc.crearOrden(db, { empresaId: 2, proveedorId, fecha: "2026-12-10", items: [{ productoId: lavandina, cantidad: 1 }] }), /proveedor activo/);

  const o = crear({ entregaEstimada: "2026-12-15" });
  const o2 = crear();
  assert.equal(Number(o2.numero.slice(3)), Number(o.numero.slice(3)) + 1, "numeración correlativa");
  let d = oc.detalleOrden(db, { empresaId: 1, ordenId: o.id });
  assert.equal(d.entrega, "pendiente");
  assert.equal(d.totalEstimado, 5000, "sólo suma los ítems con precio");

  const remito = (items, extraDatos = {}) => ing.crearRemito({ empresaId: 1, proveedorId, numero: `R${Date.now()}${Math.random()}`,
    ordenCompraId: o.id, items, ...extraDatos });
  // Insumo que no está en la orden u orden de otro proveedor: no entra.
  assert.throws(() => remito([{ productoId: extra, cantidad: 1 }]), /No están en la orden.*OC Extra/);
  assert.throws(() => remito([{ productoId: lavandina, cantidad: 1 }], { proveedorId: otroProv }), /otro proveedor/);

  remito([{ productoId: lavandina, cantidad: 60 }]);
  d = oc.detalleOrden(db, { empresaId: 1, ordenId: o.id });
  assert.equal(d.entrega, "parcial");
  const lav = d.items.find((x) => x.productoId === lavandina);
  assert.deepEqual([lav.recibido, lav.pendiente], [60, 40]);
  assert.equal(d.remitos.length, 1);
  assert.equal(stock(lavandina), 10, "cargar el remito no sube el stock");
  assert.equal(ing.listarIngresos({ empresaId: 1 }).find((r) => r.id === d.remitos[0].id).orden, o.numero);

  remito([{ productoId: lavandina, cantidad: 40 }, { productoId: detergente, cantidad: 20 }]);
  assert.equal(oc.detalleOrden(db, { empresaId: 1, ordenId: o.id }).entrega, "completa");

  // Con mercadería recibida no se anula: se cierra. Cerrada, no acepta más remitos.
  assert.throws(() => oc.terminarOrden(db, { empresaId: 1, ordenId: o.id, accion: "anular", motivo: "x" }), /cerrala/);
  assert.throws(() => oc.terminarOrden(db, { empresaId: 1, ordenId: o.id, accion: "cerrar", motivo: " " }), /por qué/);
  oc.terminarOrden(db, { empresaId: 1, ordenId: o.id, accion: "cerrar", motivo: "completa", usuario: "test" });
  assert.throws(() => remito([{ productoId: lavandina, cantidad: 1 }]), /está cerrada/);
  oc.terminarOrden(db, { empresaId: 1, ordenId: o2.id, accion: "anular", motivo: "el proveedor no tiene stock" });
  assert.equal(oc.listarOrdenes(db, { empresaId: 1, estado: "abierta", proveedorId }).length, 0);
  assert.equal(oc.listarOrdenes(db, { empresaId: 1, proveedorId }).length, 2);

  // Pazar no ve ni toca las órdenes de Kazaro.
  assert.equal(oc.listarOrdenes(db, { empresaId: 2, proveedorId }).length, 0);
  assert.throws(() => oc.detalleOrden(db, { empresaId: 2, ordenId: o.id }), /no encontrada/);
  // Un remito sin orden sigue funcionando como antes.
  assert.ok(ing.crearRemito({ empresaId: 1, proveedorId, numero: `RS${Date.now()}`, items: [{ productoId: extra, cantidad: 1 }] }));
});
