// El informe clásico tiene que dar lo mismo que el nuevo (/reports/panel) y
// cerrar consigo mismo: las tarjetas contaban sólo los 10 primeros, el día se
// tomaba en UTC y el mes en curso se comparaba con uno entero.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = path.join(os.tmpdir(), `kz_infclasico_${Date.now()}.db`);
const origen = path.resolve(import.meta.dirname, "../Kazaro.db");
const hayBase = fs.existsSync(origen);
const op = { skip: !hayBase };
let db, router, unif, s1, dep, hijo, prods;

function pedir(ruta, query = {}, params = {}, empresaId = 1) {
  const capa = router.stack.find((l) => l.route?.path === ruta);
  let code = 200, cuerpo;
  const res = { status: (c) => { code = c; return res; }, json: (x) => { cuerpo = x; return res; } };
  capa.route.stack.at(-1).handle({ query, params, user: { id: 1, empresaId } }, res);
  return { code, ...cuerpo };
}
const ar = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const alta = (tabla, o) => Number(db.prepare(
  `INSERT INTO ${tabla} (${Object.keys(o)}) VALUES (${Object.keys(o).map(() => "?")})`).run(...Object.values(o)).lastInsertRowid);
function pedido(servicio, fecha, items, extra = {}) {
  const id = alta("Pedidos", { EmpleadoID: 1, Rol: "supervisor", Total: 0, empresa_id: 1, Status: "closed", Fecha: fecha, ServicioID: servicio, contabilizado_at: fecha, ...extra });
  for (const [p, cant, precio, pend = 0, nombre = `P${p}`] of items) {
    alta("PedidoItems", { PedidoID: id, ProductoID: p, Nombre: nombre, Codigo: `C${p}`, Precio: precio, Cantidad: cant, Subtotal: cant * precio, cantidad_pendiente: pend });
  }
  return id;
}
const producto = (n, extra = {}) => alta("Productos", { ProductName: n, Precio: 10, Stock: 5, empresa_id: 1, is_active: 1, ...extra });
const servicio = (n, e = 1) => alta("Servicios", { ServicioNombre: `${n} ${Date.now()}`, empresa_id: e });
const M = { year: "2031", month: "3" };
const panel = (modo = "insumos") => pedir("/panel", { desde: "2031-03-01", hasta: "2031-03-31", modo });

before(async () => {
  if (!hayBase) return;
  fs.copyFileSync(origen, tmp);
  process.env.DB_PATH = tmp;
  ({ db } = await import("../src/db.js"));
  ({ default: router } = await import("../src/routes/reports.js"));
  let cat = db.prepare("SELECT CategoriaID FROM Categorias WHERE CategoriaNombre='Uniformes'").pluck().get();
  cat ??= alta("Categorias", { CategoriaNombre: "Uniformes" });
  unif = producto("CAMISA", { CategoriaID: cat });
  prods = Array.from({ length: 14 }, (_, i) => producto(`INS${i}`));
  const servs = Array.from({ length: 13 }, (_, i) => servicio(`SRV${i}`));
  s1 = servs[0];
  servs.forEach((s, i) => pedido(s, "2031-03-10 15:00:00", [[prods[i], 10 + i, 7.5], [unif, 1, 1000]]));
  pedido(null, "2031-03-10 15:00:00", [[prods[13], 3, 50]], { Rol: "administrativo" });
  pedido(s1, "2031-03-11 01:30:00", [[prods[0], 2, 7.5, 0, "NOMBRE NUEVO"]]); // 10/03 22:30 en Argentina
  pedido(s1, "2031-04-01 02:00:00", [[prods[0], 1, 7.5]]);                     // 31/03 23:00
  pedido(s1, "2031-03-12 15:00:00", [[prods[1], 4, 9, 4]]);                    // no se entregó nada
  dep = alta("warehouses", { name: `DEP ${Date.now()}`, linked_service_id: String(servicio("DEP")) });
  hijo = servicio("HIJO");
  alta("warehouse_services", { warehouse_id: dep, service_id: String(hijo) });
  pedido(hijo, "2031-03-15 15:00:00", [[prods[2], 100, 100], [unif, 5, 1000]]); // ni insumos ni uniformes
});
after(() => { try { db?.close(); } catch {} for (const e of ["", "-wal", "-shm"]) { try { fs.unlinkSync(tmp + e); } catch {} } });

const suma = (l, k) => l.reduce((a, r) => a + r[k], 0);
const cerca = (a, b, m) => assert.ok(Math.abs(a - b) < 0.005, `${m || ""}: ${a} vs ${b}`);

test("mensual: no se corta en 10 y cierra con el informe nuevo", op, () => {
  const m = pedir("/monthly", M), p = panel();
  assert.equal(m.totals.ordersCount, p.kpis.pedidos);
  assert.equal(m.totals.itemsCount, p.kpis.unidades);
  cerca(m.totals.amount, p.kpis.monto);
  assert.equal(m.top_services.filter((s) => s.serviceId != null).length, p.kpis.servicios);
  assert.equal(p.kpis.servicios, 13);
  assert.equal(m.top_products.length, p.kpis.insumos, "renombrado cuenta una vez");
  for (const l of [m.top_services, m.top_products]) {
    cerca(suma(l, "amount"), m.totals.amount);
    assert.equal(suma(l, "qty"), m.totals.itemsCount);
  }
  cerca(suma(m.by_day, "monto"), m.totals.amount);
  assert.equal(suma(m.by_day, "pedidos"), m.totals.ordersCount);
});

test("el día es el argentino", op, () => {
  const dias = pedir("/monthly", M).by_day.map((d) => d.day);
  assert.deepEqual(dias, ["2031-03-10", "2031-03-31"]);
  const det = pedir("/service/:serviceId", M, { serviceId: String(s1) });
  assert.deepEqual(det.by_day.map((d) => d.day), dias);
  assert.ok(det.orders.every((o) => dias.includes(o.fecha.slice(0, 10))));
});

test("trazabilidad: mismos totales, sin uniformes", op, () => {
  const m = pedir("/monthly", M), t = pedir("/traceability", { ...M, top: "8" });
  cerca(t.summary.totalOutgoingAmount, m.totals.amount);
  assert.equal(t.summary.totalOutgoingQty, m.totals.itemsCount);
  for (const l of [t.outgoing, t.byService, t.supervisors, t.byRole]) cerca(suma(l, "amount"), m.totals.amount);
  assert.equal(suma(t.byRole, "pedidos"), m.totals.ordersCount);
  assert.ok(t.byService.some((s) => s.serviceName === "Sin servicio"));
  assert.ok(!t.topExpensive.some((x) => x.productId === unif));
});

test("trazabilidad: ingresa lo facturado, y las alertas son por cobertura", op, () => {
  const g = (o) => alta("ingresos_mercaderia", { empresa_id: 1, proveedor: "P", numero: String(Math.random()), fecha: "2031-03-01", estado: "x", ...o });
  alta("ingreso_items", { ingreso_id: g({ facturado_at: "2031-03-05 12:00:00" }), producto_id: prods[0], cantidad: 40, precio_unitario: 3 });
  alta("ingreso_items", { ingreso_id: g({}), producto_id: prods[0], cantidad: 999, precio_unitario: 3 });
  alta("ingreso_items", { ingreso_id: g({ empresa_id: 2, facturado_at: "2031-03-05 12:00:00" }), producto_id: prods[0], cantidad: 777, precio_unitario: 3 });
  const s = pedir("/traceability", M);
  assert.equal(s.summary.totalIncomingQty, 40);
  cerca(s.summary.totalIncomingAmount, 120);
  assert.ok(s.stockAlerts.every((a) => a.meses <= 2));
});

test("detalle de servicio: todos los insumos, y los uniformes no gastan presupuesto", op, () => {
  pedido(s1, "2031-03-20 15:00:00", prods.concat(Array.from({ length: 4 }, (_, i) => producto(`MAS${i}`))).map((p) => [p, 1, 5]));
  alta("service_budget", { ServicioID: s1, Presupuesto: 1000 });
  const d = pedir("/service/:serviceId", M, { serviceId: String(s1) });
  assert.equal(d.top_products.length, 19, "18 insumos y la camisa");
  for (const l of [d.top_products, d.by_day.map((x) => ({ amount: x.monto })), d.orders.map((o) => ({ amount: o.total }))]) cerca(suma(l, "amount"), d.totals.amount);
  assert.equal(d.orders.length, d.totals.ordersCount);
  cerca(d.service.usado, d.totals.amount - 1000);
  cerca(d.service.utilization, d.service.usado / 1000);
});

test("uniformes: cierra con el informe nuevo", op, () => {
  const c = pedir("/category/by-name/:name", M, { name: "Uniformes" }), p = panel("uniformes");
  cerca(c.totals.amount, p.kpis.monto);
  assert.equal(c.totals.itemsCount, p.kpis.unidades);
  for (const l of [c.top_products, c.by_service]) cerca(suma(l, "amount"), c.totals.amount);
});

test("anual: cada mes es el mensual, y el total la suma", op, () => {
  const a = pedir("/yearly", { year: "2031" }), m = pedir("/monthly", M);
  cerca(a.months[2].amount, m.totals.amount);
  assert.equal(a.months[2].ordersCount, m.totals.ordersCount);
  cerca(a.totals.amount, suma(a.months, "amount"));
});

test("mes en curso: se compara contra el mismo tramo, y la estimación usa meses cerrados", op, () => {
  const hoy = new Date(Date.now() - 3 * 3600e3), y = hoy.getUTCFullYear(), mes = hoy.getUTCMonth() + 1;
  const ini = Date.UTC(y, mes - 1, 1, 3), antes = Date.UTC(y, mes - 2, 1, 3);
  const tramo = Math.min(Date.now() - ini, ini - antes);
  const q = { year: String(y), month: String(mes) };
  const a = pedir("/monthly", q);
  assert.equal(a.en_curso, true);
  pedido(s1, ar(antes + tramo / 2), [[prods[0], 1, 1000]]);
  if (tramo < ini - antes) pedido(s1, ar(antes + tramo + 3600e3), [[prods[0], 1, 5000]]);
  cerca(pedir("/monthly", q).prev_totals.amount - a.prev_totals.amount, 1000);

  const sig = mes === 12 ? { year: y + 1, month: 1 } : { year: y, month: mes + 1 };
  const f = pedir("/forecast", sig);
  assert.ok(f.series.every((s) => Date.UTC(s.year, s.month, 1, 3) <= Date.now()));
  const f0 = f.forecast.amount;
  pedido(s1, ar(Date.now() - 1000), [[prods[0], 1, 9e6]]);
  cerca(pedir("/forecast", sig).forecast.amount, f0, "lo del mes en curso no mueve la estimación");
});

test("depósito: una corrección resta de los ingresos, y el precio 0 toma el del pedido", op, () => {
  const padre = db.prepare("SELECT linked_service_id FROM warehouses WHERE id=?").pluck().get(dep);
  const ent = pedido(Number(padre), "2031-03-02 15:00:00", [[prods[3], 6, 11]]);
  const sal = pedido(hijo, "2031-03-03 15:00:00", [[prods[3], 4, 11]]);
  const mov = (type, qty, s, p) => alta("warehouse_movements", { warehouse_id: dep, product_id: String(prods[3]), type, qty, service_id: String(s), pedido_id: p, price: 0, subtotal: 0, created_at: "2031-03-04 01:00:00" });
  mov("IN", 10, padre, ent); mov("OUT", 4, padre, ent); mov("OUT", 5, hijo, sal); mov("IN", 1, hijo, sal);
  const w = pedir("/warehouse/:id", M, { id: String(dep) });
  assert.deepEqual(w.totals_in, { ordersCount: 1, itemsCount: 6, amount: 66 });
  assert.deepEqual(w.totals, { ordersCount: 1, itemsCount: 4, amount: 44 });
  for (const l of [w.by_service, w.top_products]) assert.equal(suma(l, "amount"), 44);
  assert.equal(w.by_day[0].day, "2031-03-03");
  assert.equal(pedir("/warehouse/:id", M, { id: String(dep) }, 2).code, 404, "Pazar no ve depósitos de Kazaro");
});

test("informe nuevo: las devoluciones de insumos no aparecen en uniformes", op, () => {
  const p = pedido(s1, "2031-03-21 15:00:00", [[prods[5], 5, 10], [unif, 2, 1000]]);
  const dev = (prod, c) => alta("devoluciones", { pedido_id: p, producto_id: prod, cantidad: c, empresa_id: 1, estado: "aprobada", tipo: "no_usado", fecha_solicitud: "2031-03-22 15:00:00" });
  dev(prods[5], 3); dev(unif, 1);
  assert.equal(panel("insumos").devoluciones.unidades, 3);
  assert.equal(panel("uniformes").devoluciones.unidades, 1);
});
