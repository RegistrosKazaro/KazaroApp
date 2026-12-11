// Parte 3b de la réplica de Flexxus (10/12/2026): factura de compra completa.
// Lo que se vigila: la letra según la condición de IVA del proveedor, el IVA
// por alícuota y que el total cierre al centavo. Y que con ficha de proveedor
// el stock siga subiendo una sola vez.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validarComprobante } from "../src/facturasCompra.js";

const RI = 1, MONO = 6;
const facturaA = {
  letra: "A", puntoVenta: 3, numero: 1234,
  alicuotas: [{ alicuota: 21, neto: 1000 }, { alicuota: 10.5, neto: 200, iva: 21 }],
  percepciones: [{ tipo: "IVA", importe: 30 }, { tipo: "IIBB", jurisdiccion: "Córdoba", importe: 12.34 }],
  noGravado: 5.1, exento: 0, impuestosInternos: 0,
  total: 1000 + 210 + 200 + 21 + 30 + 12.34 + 5.1,   // 1478.44
};

test("factura A de un Responsable Inscripto: cierra y calcula el IVA que falta", () => {
  const f = validarComprobante(facturaA, RI);
  assert.equal(f.numero_completo, "A 00003-00001234");
  assert.deepEqual(f.alicuotas, [{ alicuota: 21, neto: 1000, iva: 210 }, { alicuota: 10.5, neto: 200, iva: 21 }]);
  assert.equal(f.total, 1478.44);
});

test("si los importes no suman el total, no entra (al centavo)", () => {
  assert.throws(() => validarComprobante({ ...facturaA, total: 1478.45 }, RI), /suman \$1478\.44/);
});

test("el IVA tiene que corresponder al neto (con tolerancia de redondeo)", () => {
  const conIva = (iva) => ({ ...facturaA, alicuotas: [{ alicuota: 21, neto: 1000, iva }], percepciones: [], noGravado: 0, total: 1000 + iva });
  assert.equal(validarComprobante(conIva(210.07), RI).total, 1210.07);   // redondeo por línea: pasa
  assert.throws(() => validarComprobante(conIva(212), RI), /no corresponde al neto/);
});

test("la letra tiene que ser la que corresponde a la condición de IVA", () => {
  assert.throws(() => validarComprobante({ ...facturaA, letra: "C" }, RI), /corresponde A o M/);
  assert.throws(() => validarComprobante({ ...facturaA }, MONO), /corresponde C/);
});

test("una factura C no discrimina IVA ni lleva percepción de IVA", () => {
  const c = { letra: "C", puntoVenta: 1, numero: 9, noGravado: 500, total: 500 };
  assert.equal(validarComprobante(c, MONO).no_gravado, 500);
  assert.throws(() => validarComprobante({ ...c, alicuotas: [{ alicuota: 21, neto: 100 }], total: 621 }, MONO), /no discrimina IVA/);
  assert.throws(() => validarComprobante({ ...c, percepciones: [{ tipo: "IVA", importe: 5 }], total: 505 }, MONO), /sólo va en facturas A o M/);
});

test("percepción de IIBB sin provincia, alícuota rara o número fuera de rango: no entra", () => {
  assert.throws(() => validarComprobante({ ...facturaA, percepciones: [{ tipo: "IIBB", importe: 1 }] }, RI), /provincia/);
  assert.throws(() => validarComprobante({ ...facturaA, alicuotas: [{ alicuota: 19, neto: 1 }] }, RI), /inválida/);
  assert.throws(() => validarComprobante({ ...facturaA, puntoVenta: 0 }, RI), /punto de venta/);
});

/* ===== Con la base: remito con ficha → factura completa → stock ===== */
const tmp = path.join(os.tmpdir(), `kz_facturas_${Date.now()}.db`);
const origen = path.resolve(import.meta.dirname, "../Kazaro.db");
const op = { skip: !fs.existsSync(origen) };
let db, ing, prov;

before(async () => {
  if (op.skip) return;
  fs.copyFileSync(origen, tmp);
  process.env.DB_PATH = tmp;
  ({ db } = await import("../src/db.js"));
  ing = await import("../src/ingresos.js");
  prov = await import("../src/proveedores.js");
});
after(() => {
  try { db?.close(); } catch {}
  for (const e of ["", "-wal", "-shm"]) { try { fs.unlinkSync(tmp + e); } catch {} }
});

test("remito con ficha: sin factura completa no sube el stock; con ella sí, y no se repite", op, () => {
  const { id: proveedorId } = prov.crear(db, { empresaId: 1, datos: { razonSocial: "Química Test SA", cuit: "30123456781", condicionIva: RI } });
  const code = `FC${Date.now()}`.slice(-14);
  const p = Number(db.prepare(`INSERT INTO Productos (ProductName, Precio, Stock, empresa_id, is_active, Code) VALUES (?, 1, 100, 1, 1, ?)`)
    .run(`FC ${code}`, code).lastInsertRowid);
  const stock = () => Number(db.prepare(`SELECT Stock FROM Productos WHERE ProductID = ?`).get(p).Stock);

  const remito = () => {
    const id = ing.crearRemito({ empresaId: 1, proveedorId, numero: `R${Date.now()}${Math.random()}`, items: [{ productoId: p, cantidad: 10 }] });
    return { id, itemId: db.prepare(`SELECT id FROM ingreso_items WHERE ingreso_id = ?`).get(id).id };
  };
  const r1 = remito();
  assert.equal(db.prepare(`SELECT proveedor FROM ingresos_mercaderia WHERE id = ?`).get(r1.id).proveedor, "Química Test SA");

  const lineas = [{ itemId: r1.itemId, cantidad: 10, precioUnitario: 100 }];
  // Sólo el número, como antes: con ficha ya no alcanza.
  assert.throws(() => ing.asociarFactura({ empresaId: 1, ingresoId: r1.id, numeroFactura: "A-1", lineas }), /letra/);
  assert.throws(() => ing.asociarFactura({ empresaId: 1, ingresoId: r1.id, lineas, comprobante: { ...facturaA, total: 1 } }), /suman/);
  assert.equal(stock(), 100);

  const r = ing.asociarFactura({ empresaId: 1, ingresoId: r1.id, fechaFactura: "2026-12-10", lineas, comprobante: facturaA });
  assert.equal(stock(), 110);
  const det = ing.detalleIngreso({ empresaId: 1, ingresoId: r1.id });
  assert.equal(det.factura_numero, "A 00003-00001234");
  assert.equal(det.factura.id, r.facturaId);
  assert.equal(det.factura.total, 1478.44);
  assert.equal(det.factura.percepciones[1].jurisdiccion, "Córdoba");

  // La misma factura del mismo proveedor no se carga dos veces.
  const r2 = remito();
  assert.throws(() => ing.asociarFactura({ empresaId: 1, ingresoId: r2.id, lineas: [{ itemId: r2.itemId, cantidad: 10 }], comprobante: facturaA }), /ya está cargada/);
  assert.equal(stock(), 110);

  // Pazar no puede usar la ficha de Kazaro.
  assert.throws(() => ing.crearRemito({ empresaId: 2, proveedorId, numero: "X", items: [{ productoId: p, cantidad: 1 }] }), /no existe/);
});

/* ===== Parte 3c: notas de crédito/débito y cuenta corriente ===== */
test("cuenta corriente: la factura suma, la NC resta, la ND suma; vencimientos y separación por empresa", op, async () => {
  const fc = await import("../src/facturasCompra.js");
  const { id: proveedorId } = prov.crear(db, { empresaId: 1, datos: { razonSocial: "Cuenta Test SA", cuit: "20123456786", condicionIva: RI, plazoPagoDias: "30" } });
  const code = `CC${Date.now()}`.slice(-14);
  const p = Number(db.prepare(`INSERT INTO Productos (ProductName, Precio, Stock, empresa_id, is_active, Code) VALUES (?, 1, 0, 1, 1, ?)`)
    .run(`CC ${code}`, code).lastInsertRowid);
  const rid = ing.crearRemito({ empresaId: 1, proveedorId, numero: `RCC${Date.now()}`, items: [{ productoId: p, cantidad: 1 }] });
  const itemId = db.prepare(`SELECT id FROM ingreso_items WHERE ingreso_id = ?`).get(rid).id;
  const factura = { letra: "A", puntoVenta: 1, numero: 50, alicuotas: [{ alicuota: 21, neto: 1000 }], total: 1210 };
  ing.asociarFactura({ empresaId: 1, ingresoId: rid, fechaFactura: "2026-11-01", lineas: [{ itemId, cantidad: 1 }], comprobante: factura });

  const nota = (tipo, total, extra = {}) => fc.cargarNota(db, { empresaId: 1, proveedorId, tipo, fecha: "2026-11-05", observaciones: "devolución",
    comprobante: { letra: "A", puntoVenta: 1, numero: 50, alicuotas: [{ alicuota: 21, neto: total / 1.21 }], total }, ...extra });
  // La NC tiene su propia numeración: el mismo número que la factura no choca.
  nota("NC", 121);
  nota("ND", 242);
  assert.throws(() => nota("NC", 121), /ya está cargada/);
  assert.throws(() => nota("NC", 121, { observaciones: " " }), /motivo/);
  assert.throws(() => nota("XX", 121), /tipo de comprobante/);
  assert.throws(() => fc.cargarNota(db, { empresaId: 2, proveedorId, tipo: "NC", fecha: "2026-11-05", observaciones: "x", comprobante: {} }), /no encontrado/);

  const cc = fc.cuentaCorriente(db, { empresaId: 1, proveedorId });
  assert.deepEqual(cc.movimientos.map((m) => [m.tipo, m.debe, m.haber, m.saldo]), [
    ["FC", 1210, 0, 1210], ["NC", 0, 121, 1089], ["ND", 242, 0, 1331],
  ]);
  assert.equal(cc.saldo, 1331);
  assert.equal(cc.movimientos[0].vencimiento, "2026-12-01");   // 01/11 + 30 días
  assert.equal(cc.movimientos[0].vencido, true);
  assert.equal(cc.movimientos[1].vencimiento, null, "la NC no vence");
  assert.match(cc.movimientos[0].remitos, /^RCC/);
  assert.equal(fc.saldos(db, 1).get(proveedorId), 1331);
  assert.equal(fc.saldos(db, 2).get(proveedorId), undefined);
  assert.throws(() => fc.cuentaCorriente(db, { empresaId: 2, proveedorId }), /no encontrado/);
});

test("factura sin remito (flete, servicio): entra a la cuenta y al libro IVA, sin stock", op, async () => {
  const fc = await import("../src/facturasCompra.js");
  const { id: proveedorId } = prov.crear(db, { empresaId: 1, datos: { razonSocial: "Fletes Test SA", cuit: "30711112223", condicionIva: RI } });
  const stockAntes = db.prepare(`SELECT SUM(COALESCE(Stock,0)) s FROM Productos WHERE empresa_id = 1`).get().s;
  const comp = (numero) => ({ letra: "A", puntoVenta: 3, numero, alicuotas: [{ alicuota: 21, neto: 10000 }], total: 12100 });
  const f = fc.cargarNota(db, { empresaId: 1, proveedorId, tipo: "FC", fecha: "2026-12-05", observaciones: "flete Córdoba–Río Cuarto", comprobante: comp(77) });
  assert.match(f.numero, /A 00003-00000077/);
  assert.throws(() => fc.cargarNota(db, { empresaId: 1, proveedorId, tipo: "FC", fecha: "2026-12-05", observaciones: "x", comprobante: comp(77) }), /ya está cargada/);
  assert.throws(() => fc.cargarNota(db, { empresaId: 1, proveedorId, tipo: "FC", fecha: "2026-12-05", observaciones: "", comprobante: comp(78) }), /concepto/);

  const cc = fc.cuentaCorriente(db, { empresaId: 1, proveedorId });
  assert.deepEqual(cc.movimientos.map((m) => [m.tipo, m.debe, m.remitos ?? null, m.observaciones]), [["FC", 12100, null, "flete Córdoba–Río Cuarto"]]);
  assert.equal(cc.saldo, 12100);
  const libro = fc.libroIvaCompras(db, { empresaId: 1, periodo: "2026-12" });
  assert.ok(JSON.stringify(libro).includes("Fletes Test SA"), "la factura sin remito va al libro IVA");
  assert.equal(db.prepare(`SELECT SUM(COALESCE(Stock,0)) s FROM Productos WHERE empresa_id = 1`).get().s, stockAntes);
});

/* ===== Parte 3d: pagos ===== */
test("pagos: combina medios, se imputa a facturas, marca vencidas y se puede anular", op, async () => {
  const fc = await import("../src/facturasCompra.js");
  const { id: proveedorId } = prov.crear(db, { empresaId: 1, datos: { razonSocial: "Pagos Test SA", cuit: "20111111112", condicionIva: RI, plazoPagoDias: "10" } });
  const nd = (numero, total, fecha) => fc.cargarNota(db, { empresaId: 1, proveedorId, tipo: "ND", fecha, observaciones: "x",
    comprobante: { letra: "A", puntoVenta: 2, numero, alicuotas: [{ alicuota: 21, neto: total / 1.21 }], total } }).id;
  const vieja = nd(1, 1210, "2026-01-01");     // vence 11/01: vencida
  const otra = nd(2, 605, "2026-01-02");
  const pagar = (extra) => fc.registrarPago(db, { empresaId: 1, proveedorId, fecha: "2026-02-01", usuario: "test", ...extra });

  assert.equal(fc.cuentaCorriente(db, { empresaId: 1, proveedorId }).movimientos[0].vencido, true);
  // Validaciones de cada medio.
  assert.throws(() => pagar({ medios: [] }), /al menos un medio/);
  assert.throws(() => pagar({ medios: [{ medio: "transferencia", importe: 10 }] }), /número de operación/);
  assert.throws(() => pagar({ medios: [{ medio: "echeq", importe: 10, numero: "1", banco: "Galicia" }] }), /fecha de cobro/);
  assert.throws(() => pagar({ medios: [{ medio: "trueque", importe: 10 }] }), /elegí/);
  // No se puede pagar más de lo que falta ni imputar más que el pago.
  assert.throws(() => pagar({ medios: [{ medio: "efectivo", importe: 2000 }], imputaciones: [{ facturaId: vieja, importe: 1300 }] }), /quedan \$1210/);
  assert.throws(() => pagar({ medios: [{ medio: "efectivo", importe: 100 }], imputaciones: [{ facturaId: vieja, importe: 200 }] }), /supera el total/);

  // Pago combinado: 1000 transferencia + 300 e-cheq; 1210 a la vieja, 90 a la otra.
  const p1 = pagar({ medios: [{ medio: "transferencia", importe: 1000, numero: "OPE-55", banco: "Nación" },
    { medio: "echeq", importe: 300, numero: "778", banco: "Galicia", fechaCobro: "2026-03-01" }],
  imputaciones: [{ facturaId: vieja, importe: 1210 }, { facturaId: otra, importe: 90 }] });
  assert.equal(p1.total, 1300);
  const p2 = pagar({ medios: [{ medio: "efectivo", importe: 15 }] });   // a cuenta
  assert.equal(Number(p2.numero.slice(3)), Number(p1.numero.slice(3)) + 1, "numeración correlativa");

  let cc = fc.cuentaCorriente(db, { empresaId: 1, proveedorId });
  const fila = (id, tipo) => cc.movimientos.find((m) => m.id === id && m.tipo === tipo);
  assert.equal(fila(vieja, "ND").pendiente, 0);
  assert.equal(fila(vieja, "ND").vencido, false, "pagada: ya no está vencida");
  assert.equal(fila(otra, "ND").pendiente, 515);
  assert.match(fila(p1.id, "OP").medios, /Transferencia Nación N° OPE-55 · E-cheq Galicia N° 778 cobro 2026-03-01/);
  assert.match(fila(p1.id, "OP").aplicado, /A 00002-00000001/);
  assert.equal(cc.saldo, 1815 - 1315);
  assert.equal(fc.saldos(db, 1).get(proveedorId), 500);

  // Anular: vuelve la deuda y la factura queda impaga otra vez.
  assert.throws(() => fc.anularPago(db, { empresaId: 1, proveedorId, pagoId: p1.id, motivo: " " }), /por qué/);
  assert.throws(() => fc.anularPago(db, { empresaId: 2, proveedorId, pagoId: p1.id, motivo: "x" }), /no encontrado/);
  fc.anularPago(db, { empresaId: 1, proveedorId, pagoId: p1.id, motivo: "se cargó dos veces", usuario: "test" });
  assert.throws(() => fc.anularPago(db, { empresaId: 1, proveedorId, pagoId: p1.id, motivo: "x" }), /ya está anulado/);
  cc = fc.cuentaCorriente(db, { empresaId: 1, proveedorId });
  assert.equal(cc.saldo, 1800);
  assert.equal(fila(vieja, "ND").pendiente, 1210);
  assert.equal(fila(vieja, "ND").vencido, true);
  // Pazar no paga facturas de la ficha de Kazaro.
  assert.throws(() => fc.registrarPago(db, { empresaId: 2, proveedorId, fecha: "2026-02-01", medios: [{ medio: "efectivo", importe: 1 }] }), /no encontrado/);
});

/* ===== Parte 3e: libro IVA compras ===== */
test("libro IVA compras: códigos ARCA, NC en negativo, totales por alícuota y sólo el mes y la empresa", op, async () => {
  const fc = await import("../src/facturasCompra.js");
  const { id: proveedorId } = prov.crear(db, { empresaId: 1, datos: { razonSocial: "Libro Test SA", cuit: "20222222223", condicionIva: RI } });
  const nota = (tipo, numero, fecha, comprobante) => fc.cargarNota(db, { empresaId: 1, proveedorId, tipo, fecha, observaciones: "x",
    comprobante: { letra: "A", puntoVenta: 9, numero, ...comprobante } });
  nota("ND", 1, "2031-03-05", { alicuotas: [{ alicuota: 21, neto: 1000 }, { alicuota: 10.5, neto: 200 }],
    percepciones: [{ tipo: "IVA", importe: 30 }, { tipo: "IIBB", jurisdiccion: "Córdoba", importe: 15 }], exento: 5, total: 1481 });
  nota("NC", 1, "2031-03-20", { alicuotas: [{ alicuota: 21, neto: 100 }], total: 121 });
  nota("ND", 2, "2031-04-01", { alicuotas: [{ alicuota: 21, neto: 100 }], total: 121 });   // otro mes

  const l = fc.libroIvaCompras(db, { empresaId: 1, periodo: "2031-03" });
  const mias = l.filas.filter((f) => f.razonSocial === "Libro Test SA");
  assert.equal(mias.length, 2);
  assert.deepEqual(mias.map((f) => [f.tipo, f.codigoArca, f.total]), [["ND", 2, 1481], ["NC", 3, -121]]);
  assert.equal(mias[0].ivas[10.5], 21);
  assert.equal(mias[0].percIva, 30);
  assert.equal(mias[0].jurisdiccionesIibb, "Córdoba");
  assert.equal(mias[1].ivas[21], -21);
  const r21 = l.resumen.find((x) => x.alicuota === 21);
  assert.ok(r21.iva >= 189, "21%: 210 de la ND menos 21 de la NC");
  assert.deepEqual(l.alicuotas.slice(0, 2), [21, 10.5]);
  // Los totales cierran: neto + IVA + el resto = total.
  const t = l.totales;
  assert.equal(Math.round((t.neto + t.iva + t.noGravado + t.exento + t.percIva + t.percIibb + t.internos) * 100), Math.round(t.total * 100));
  assert.equal(fc.libroIvaCompras(db, { empresaId: 2, periodo: "2031-03" }).filas.length, 0, "Pazar no ve lo de Kazaro");
  assert.throws(() => fc.libroIvaCompras(db, { empresaId: 1, periodo: "2031-13" }), /mes/);
});
