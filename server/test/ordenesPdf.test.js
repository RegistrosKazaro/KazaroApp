import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { ordenPagoPdfBuffer } from "../src/utils/ordenesPdf.js";
import * as fc from "../src/facturasCompra.js";

test("orden de pago: detalle con lo que cancela, lo que queda a cuenta y el PDF", async () => {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE Empresas (EmpresaID INTEGER PRIMARY KEY, nombre TEXT);
    INSERT INTO Empresas VALUES (1, 'Kazaro');
    CREATE TABLE proveedores (id INTEGER PRIMARY KEY, empresa_id INTEGER, razon_social TEXT, cuit TEXT, condicion_iva INTEGER);
    INSERT INTO proveedores VALUES (5, 1, 'Fletes SA', '30711112223', 1);`);
  fc.ensureFacturasCompra(db);
  fc.ensurePagosProveedor(db);
  const f = fc.cargarNota(db, { empresaId: 1, proveedorId: 5, tipo: "FC", fecha: "2026-12-01", observaciones: "flete",
    comprobante: { letra: "A", puntoVenta: 3, numero: 77, alicuotas: [{ alicuota: 21, neto: 1000 }], total: 1210 } });
  const p = fc.registrarPago(db, { empresaId: 1, proveedorId: 5, fecha: "2026-12-10",
    medios: [{ medio: "transferencia", importe: 1500, numero: "OP123" }], imputaciones: [{ facturaId: f.id, importe: 1210 }] });

  const op = fc.detallePago(db, { empresaId: 1, proveedorId: 5, pagoId: p.id });
  assert.equal(op.empresa, "Kazaro");
  assert.equal(op.numero, "OP 00000001");
  assert.deepEqual(op.imputaciones.map((x) => [x.numero, x.importe]), [["A 00003-00000077", 1210]]);
  assert.equal(op.aCuenta, 290);
  assert.equal(op.medios[0].medioNombre, "Transferencia");
  assert.throws(() => fc.detallePago(db, { empresaId: 2, proveedorId: 5, pagoId: p.id }), /no encontrado/);

  const pdf = await ordenPagoPdfBuffer(op);
  assert.equal(pdf.subarray(0, 4).toString(), "%PDF");
});

test("orden de compra: PDF con y sin precios pactados", async () => {
  const { ordenCompraPdfBuffer } = await import("../src/utils/ordenesPdf.js");
  const base = { empresa: "Kazaro", numero: "OC 00000003", fecha: "2026-12-11", entregaEstimada: "2026-12-18", proveedor: "Prov SA",
    cuit: "30711112223", estado: "abierta", observaciones: null, usuario: "deposito" };
  const conPrecio = await ordenCompraPdfBuffer({ ...base, totalEstimado: 2000,
    items: [{ codigo: "01", nombre: "Lavandina", cantidad: 10, precioUnitario: 200 }, { codigo: "02", nombre: "Bolsas", cantidad: 5, precioUnitario: null }] });
  const sinPrecio = await ordenCompraPdfBuffer({ ...base, estado: "anulada", motivoCierre: "error", totalEstimado: null,
    items: [{ codigo: "02", nombre: "Bolsas", cantidad: 5, precioUnitario: null }] });
  for (const b of [conPrecio, sinPrecio]) assert.equal(b.subarray(0, 4).toString(), "%PDF");
});
