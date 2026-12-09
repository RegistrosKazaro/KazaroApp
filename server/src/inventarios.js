// Se abre un conteo, el deposito carga lo qeu conto y al corrarlo la app
// ajusta las diferencias con el motivo "Conteo de inventario"

// Las diferencias se mide contra el stock del momento en que se conto cada
// insumo, no contra el del cierre: si entre el conteo y el cierre salio un 

// pedido, ese movimineto se respeta.

import { registrarCambioProducto } from "./db.js";
import { ahoraUtcSql } from "./utils/fechas.js";

const falla = (status, mensaje) => Object.assign(new Error(mensaje), { status });

export function ensureInventarios(db){
    db.exec(`
    CREATE TABLE IF NOT EXISTS inventarios (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      empresa_id  INTEGER NOT NULL,
      nombre      TEXT    NOT NULL,
      estado      TEXT    NOT NULL DEFAULT 'abierto',
      creado_por  TEXT,
      creado_at   TEXT    NOT NULL,
      cerrado_por TEXT,
      cerrado_at  TEXT
    );
    CREATE TABLE IF NOT EXISTS inventario_items (
      inventario_id INTEGER NOT NULL,
      producto_id   INTEGER NOT NULL,
      stock_sistema REAL,
      contado       REAL,
      contado_por   TEXT,
      contado_at    TEXT,
      PRIMARY KEY (inventario_id, producto_id)
    );
  `);
}

function inventarioDe(db, empresaId, id){
    const inv = db.prepare("SELECT * FROM inventarios WHERE id = ? AND empresa_id = ?").get(Number(id), Number(empresaId));
    if(!inv) throw falla (404, "Inventarios no encontrado");
    return inv;
}

export function crear(db, { empresaId, nombre, usuario })
{
    const limpio = String(nombre ?? "").trim().slice(0,120);
    if(!limpio)throw falla(400, "Pone un nombre al inventario (por ejemplo: Conteo diciembre).");
    const abierto = db.prepare("SELECT id FROM inventarios WHERE empresa_id = ? AND estado = 'abierto'").get(Number(empresaId));
    if (abierto)throw falla(409, `Ya hay un inventario abierto (#${abierto.id}). Cerralo antes de abrir otro.`);

    return db.transaction(() =>{
        const id = Number(db.prepare("INSERT INTO inventarios(empresa_id, nombre, creado_por, creado_at) VALUES (?, ?, ?, ?)").run(Number(empresaId), limpio, usuario ?? null, ahoraUtcSql()).lastInsertRowid);
        db.prepare(`INSERT INTO inventario_items (inventario_id, producto_id)
                SELECT ?, ProductID FROM Productos WHERE empresa_id = ? AND COALESCE(is_active, 1) = 1`).run(id,Number(empresaId));
                return { id };
    })();
}

export function listar(db, empresaId) {
    return db.prepare(`
    SELECT i.id, i.nombre, i.estado, i.creado_por, i.creado_at, i.cerrado_por, i.cerrado_at,
           COUNT(it.producto_id) AS total, COUNT(it.contado) AS contados
    FROM inventarios i LEFT JOIN inventario_items it ON it.inventario_id = i.id
    WHERE i.empresa_id = ? GROUP BY i.id ORDER BY i.id DESC`).all(empresaId);
}

export function detalle(db,empresaId, id){
    const inv = inventarioDe(db, empresaId, id);
    const items = db.prepare(`
    SELECT it.producto_id AS productoId, p.ProductName AS nombre, p.Code AS codigo,
           COALESCE(it.stock_sistema, p.Stock, 0) AS sistema, it.contado, it.contado_por AS contadoPor,
           CASE WHEN it.contado IS NULL THEN NULL ELSE it.contado - COALESCE(it.stock_sistema, 0) END AS diferencia
    FROM inventario_items it JOIN Productos p ON p.ProductID = it.producto_id
    WHERE it.inventario_id = ? ORDER BY p.ProductName`).all(inv.id);
    return { inventario: inv, items};
}

export function guardarConteo(db, { empresaId, id, productoId, contado, usuario}){
    const inv = inventarioDe(db, empresaId, id);
    if (inv.estado !== "abierto") throw falla(409, "El inventario ya esta cerrado.");
    const borrar = contado == null || contado === "";
    const n = Number(contado);
    if (!borrar && (!Number.isFinite(n) || n < 0)) throw falla(400, "La cantidad tiene que ser un numero mayor o igual a 0.");
    const prod = db.prepare("SELECT Stock FROM Productos WHERE ProductID = ? AND empresa_id = ?").get(Number(productoId), Number(empresaId));
    if(!prod) throw falla(404, "Insumo no encontrado");

    const r = db.prepare(`UPDATE inventario_items SET contado = ?, stock_sistema = ?, contado_por = ?, contado_at = ?
                        WHERE inventario_id = ? AND producto_id = ?`).run(borrar ? null : n, borrar ? null : Number(prod.Stock ?? 0), borrar ? null : usuario ?? null, borrar ? null : ahoraUtcSql(), inv.id,
                    Number(productoId));
                    if(!r.changes)throw falla(404, "Ese insumo no esta en este inventario.");
                    return detalle(db,empresaId, id).items.find((x)=>
                    x.productoId === Number(productoId));
}

export function cerrar(db, { empresaId, id, usuario }) {
  const inv = inventarioDe(db, empresaId, id);
  if (inv.estado !== "abierto") throw falla(409, "El inventario ya está cerrado.");

  return db.transaction(() => {
    const filas = db.prepare(`
      SELECT it.producto_id AS productoId, it.contado, it.stock_sistema AS sistema, p.Stock AS actual, p.ProductName AS nombre, p.Code AS codigo
      FROM inventario_items it JOIN Productos p ON p.ProductID = it.producto_id
      WHERE it.inventario_id = ? AND it.contado IS NOT NULL AND it.contado <> COALESCE(it.stock_sistema, 0)`).all(inv.id);
    const actualizar = db.prepare("UPDATE Productos SET Stock = ? WHERE ProductID = ?");
    for (const f of filas) {
      const anterior = Number(f.actual ?? 0);
      // shortcut: si desde el conteo salió más de lo que había, queda en 0 (el stock nunca es negativo).
      const nuevo = Math.max(0, anterior + (f.contado - Number(f.sistema ?? 0)));
      actualizar.run(nuevo, f.productoId);
      registrarCambioProducto({ productId: f.productoId, nombre: f.nombre, codigo: f.codigo, campo: "stock", anterior, nuevo,
        tipo: "inventario", usuario, motivo: "Conteo de inventario", observacion: `Inventario #${inv.id}: ${inv.nombre}` });
    }
    db.prepare("UPDATE inventarios SET estado = 'cerrado', cerrado_por = ?, cerrado_at = ? WHERE id = ?").run(usuario ?? null, ahoraUtcSql(), inv.id);
    const sinContar = db.prepare("SELECT COUNT(*) FROM inventario_items WHERE inventario_id = ? AND contado IS NULL").pluck().get(inv.id);
    return { ajustados: filas.length, sinContar };
  })();
}