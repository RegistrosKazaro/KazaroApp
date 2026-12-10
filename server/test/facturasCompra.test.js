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
