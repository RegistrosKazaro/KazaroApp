// server/src/routes/admin.js
import { Router } from "express";
import XLSX from "xlsx";
import multer from "multer";
import argon2 from "argon2";
import {
  db,
  discoverCatalogSchema,
  adminCreateCategory,
  adminDeleteCategory,
  adminListCategoriesForSelect,
  adminGetProductById,
  listServiceBudgets,
  setBudgetForService,
  ensureSupervisorPivotExclusive,
  assignServiceToSupervisorExclusive,
  reassignServiceToSupervisor,
  unassignService,
  getServiceNameById,
  getEmployeeDisplayName,
  ensureServiceProductsPivot,
  registrarCambioProducto,
  leerEstadoActualProducto,
  ensureProductHistorialTable,
  audit,
  recomputeFlexxusMatch,
  listFlexxusMatch,
  softDeleteOrder,
  netosDePedidos,
  normalizarLegajo,
  normalizarDni,
  desasignarServicio,
  EMPRESA_CON_GRUPOS,
  listarRubros,
  rubroDeLaEmpresa,
  leerRubrosDeProductos,
  asignarRubroAProductos,
  definirRubrosDeServicio,
  recalcularTodosLosServicios,
  getProductIdsCategoriasSeparadas,
} from "../db.js";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { sendMail, pauseMail, resumeMail, getMailPauseState } from "../utils/mailer.js";
import { toISO, fmtAr, diaAr } from "../utils/fechas.js";
import { sinAcentosSql, normalizarBusqueda } from "../utils/busqueda.js";
import { sugerirRubro } from "../utils/rubrosSugeridos.js";
import { leerMotivoAjuste } from "../motivosAjuste.js";
import empresaRouter from "./admin_empresa_addon.js";
import {
  asignar as asignarDepositoFlexxus,
  importarConfirmados as importarDepositosFlexxus,
  listarMapeo as listarMapeoFlexxus,
  resumen as resumenMapeoFlexxus,
  compartidos as depositosCompartidos,
  ESTADOS_MAPEO,
} from "../integrations/flexxusDepositos.js";
import {
  resumen as resumenOutboxFlexxus,
  reencolarSinMapeo as reencolarFlexxus,
} from "../integrations/flexxusOutbox.js";
import { crearClienteFlexxus, configDesdeEnv } from "../integrations/flexxusClient.js";
import { probarConexion } from "../integrations/flexxusDespachador.js";
import { normalizeCode } from "../integrations/flexxusCore.js";
import { ajustesPorProducto, corteUtc } from "../integrations/flexxusCargados.js";
import * as codigosBarra from "../integrations/flexxusCodigosBarra.js";
import { leerExcelFlexxus } from "../integrations/flexxusExcel.js";
import { asignacion as asignacionMarcaUnidad } from "../marcasUnidades.js";
import { motivoParaFrenar } from "../utils/flexxusStockJob.js";
import { readAppProducts, applyStockSync, buildSyncReport, leerStock, stockEntero } from "../integrations/flexxus.js";


const router = Router();
const mustBeAdmin = [requireAuth, requireRole(["admin", "Admin"])];

const upload = multer({ storage: multer.memoryStorage() });

/* ===== Pausa de mails (para pruebas) ===== */
// Estado global en memoria; se reanuda sola al vencer. Solo admin.
router.get("/mail-pause", mustBeAdmin, (_req, res) => {
  res.json(getMailPauseState());
});
router.post("/mail-pause", mustBeAdmin, (req, res) => {
  const minutos = Number(req.body?.minutos);
  if (!Number.isFinite(minutos) || minutos < 1) {
    return res.status(400).json({ error: "Indicá los minutos a pausar (mínimo 1)." });
  }
  res.json(pauseMail(minutos));
});
router.post("/mail-resume", mustBeAdmin, (_req, res) => {
  res.json(resumeMail());
});

function prodSchemaOrThrow() {
  const sch = discoverCatalogSchema();
  if (!sch?.ok) throw new Error(sch?.reason || "No hay esquema de productos");
  return sch;
}

function qid(x) {
  return `"${String(x).replace(/"/g, '""')}"`;
}

/* =========================
   Productos (catálogo admin)
   ========================= */

router.get("/products/_schema", mustBeAdmin, (_req, res) => {
  try {
    const sch = prodSchemaOrThrow();
    res.json({
      ok: true,
      table: sch.tables.products,
      categoriesTable: sch.tables.categories || null,
      cols: sch.cols,
    });
  } catch (e) {
    res.status(500).json({ error: e?.message || "No se pudo detectar el esquema" });
  }
});

router.get("/product-categories", mustBeAdmin, (req, res) => {
  try {
    res.json(adminListCategoriesForSelect(req.user?.empresaId ?? 1));
  } catch {
    res.status(500).json({ error: "No se pudieron cargar las categorías" });
  }
});

router.post("/product-categories", mustBeAdmin, (req, res) => {
  try {
    const created = adminCreateCategory(req.body?.name ?? "", req.user?.empresaId ?? 1);
    res.status(created.created ? 201 : 200).json({ ok: true, category: created });
  } catch (e) {
    res.status(400).json({ error: e?.message || "No se pudo crear la categoría" });
  }
});

router.delete("/product-categories/:id", mustBeAdmin, (req, res) => {
  try {
    const deleted = adminDeleteCategory(req.params.id, req.user?.empresaId ?? 1);
    res.json({ ok: true, category: deleted });
  } catch (e) {
    res.status(400).json({ error: e?.message || "No se pudo eliminar la categoría" });
  }
});

router.get("/products", mustBeAdmin, (req, res) => {
  try {
    const sch = prodSchemaOrThrow();
    const { products } = sch.tables;
    const { prodId, prodName, prodPrice, prodStock, prodCode, prodCat, prodCatName } = sch.cols;

    const T        = qid(products);
    const C_ID     = qid(prodId);
    const C_NAME   = qid(prodName);
    const C_PRICE  = prodPrice  ? qid(prodPrice)  : null;
    const C_STOCK  = prodStock  ? qid(prodStock)  : null;
    const C_CODE   = prodCode   ? qid(prodCode)   : null;
    const C_CAT    = prodCat    ? qid(prodCat)    : null;
    const C_CATNAME= !prodCat && prodCatName ? qid(prodCatName) : null;

    const q         = String(req.query.q ?? "").trim();
    // Sin acentos y sin importar mayúsculas, igual que el resto de la app.
    const like      = `%${normalizarBusqueda(q)}%`;
    const empresaId = req.user?.empresaId ?? 1;

    const prodCols   = db.prepare(`PRAGMA table_info(${products})`).all().map(c => c.name.toLowerCase());
    const hasEmpresa = prodCols.includes("empresa_id");
    const hasIsActive= prodCols.includes("is_active");
    const hasCodBarra = prodCols.includes("codigo_barra");
    // La categoría se filtra acá y no en el navegador: con más de 1.000 insumos,
    // filtrar sobre los primeros N dejaba categorías enteras afuera (Papel, 18/11/2026).
    const catId = C_CAT && String(req.query.catId ?? "").trim() !== "" ? Number(req.query.catId) : null;

    const conds = [];
    if (q) conds.push(`(${sinAcentosSql(C_NAME)} LIKE @like
               ${C_CODE ? `OR ${sinAcentosSql(C_CODE)} LIKE @like` : ""}
                OR CAST(${C_ID} AS TEXT) LIKE @like
               ${hasCodBarra ? "OR codigo_barra LIKE @like" : ""})`);
    if (hasEmpresa) conds.push(`empresa_id = ${Number(empresaId)}`);
    if (Number.isInteger(catId)) conds.push(`${C_CAT} = ${catId}`);
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";

    const sql = `
      SELECT ${C_ID} AS id,
             ${C_NAME} AS name
             ${hasIsActive ? ", COALESCE(is_active, 1) AS is_active" : ""}
             ${prodCols.includes("retornable") ? ", COALESCE(retornable, 0) AS retornable" : ""}
             ${hasCodBarra ? ", codigo_barra AS codigoBarra" : ""}
             ${C_CAT     ? `, ${C_CAT}     AS categoryId`   : ""}
             ${C_CATNAME ? `, ${C_CATNAME} AS categoryName` : ""}
             ${C_CODE    ? `, ${C_CODE}    AS code`         : ""}
             ${C_PRICE   ? `, ${C_PRICE}   AS price`        : ""}
             ${C_STOCK   ? `, ${C_STOCK}   AS stock`        : ""}
      FROM ${T}
      ${where}
      ORDER BY ${C_NAME} COLLATE NOCASE
      LIMIT 3000
    `;

    res.json(db.prepare(sql).all({ like }));
  } catch (e) {
    console.error("GET /admin/products error:", e);
    res.status(500).json({ error: "Error al listar productos" });
  }
});

/* =========================
   Export / Import Excel
   ========================= */

router.get("/products/export", mustBeAdmin, (req, res) => {
  try {
    const sch = prodSchemaOrThrow();
    const { products, categories } = sch.tables;
    const { prodId, prodName, prodPrice, prodStock, prodCode, prodCat, prodCatName } = sch.cols;

    // Sólo los productos de la empresa del admin, igual que el listado.
    // Antes no filtraba y el Excel de Kazaro traía también los de Pazar.
    const empresaId  = Number(req.user?.empresaId ?? 1);
    const prodCols   = db.prepare(`PRAGMA table_info(${products})`).all().map(c => c.name.toLowerCase());
    const eWhere     = prodCols.includes("empresa_id") ? `WHERE p.empresa_id = ${empresaId}` : "";

    let sql = `
      SELECT p.${prodId} AS id,
             p.${prodName} AS name
             ${prodCode  ? `, p.${prodCode}  AS code`  : `, NULL AS code`}
             ${prodPrice ? `, p.${prodPrice} AS price` : `, NULL AS price`}
             ${prodStock ? `, p.${prodStock} AS stock` : `, NULL AS stock`}
             ${prodCat   ? `, p.${prodCat}   AS categoryId` : `, NULL AS categoryId`}
             , p.image_url AS imageUrl
    `;

    if (prodCat && categories) {
      const catInfo = db.prepare(`PRAGMA table_info('${categories}')`).all();
      const catCols = catInfo.map((c) => String(c.name));
      const catIdCol = catCols.find((c) => /(^id$|categoriaid$|categoryid$)/i.test(c)) || catCols[0];
      const catNameCol = catCols.find((c) => /(name|nombre)/i.test(c)) || catCols[1] || catCols[0];

      sql += `, c.${catNameCol} AS categoryName
              FROM ${products} p
              LEFT JOIN ${categories} c
                ON CAST(c.${catIdCol} AS TEXT) = CAST(p.${prodCat} AS TEXT)
              ${eWhere}
              ORDER BY p.${prodName} COLLATE NOCASE
              LIMIT 5000`;
    } else if (prodCatName) {
      sql += `, p.${prodCatName} AS categoryName
              FROM ${products} p
              ${eWhere}
              ORDER BY p.${prodName} COLLATE NOCASE
              LIMIT 5000`;
    } else {
      sql += `, NULL AS categoryName
              FROM ${products} p
              ${eWhere}
              ORDER BY p.${prodName} COLLATE NOCASE
              LIMIT 5000`;
    }

    const rows = db.prepare(sql).all();

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(
      rows.map((r) => ({
        id: r.id,
        name: r.name,
        code: r.code ?? "",
        price: r.price ?? "",
        stock: r.stock ?? "",
        categoryName: r.categoryName ?? "",
        categoryId: r.categoryId ?? "",
      }))
    );
    XLSX.utils.book_append_sheet(wb, ws, "Productos");

    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });

    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="productos.xlsx"`);
    return res.send(buf);
  } catch (e) {
    console.error("GET /admin/products/export error:", e);
    return res.status(500).json({ error: "No se pudo exportar el Excel" });
  }
});

router.post("/products/import", mustBeAdmin, upload.single("file"), (req, res) => {
  try {
    if (!req.file?.buffer) {
      return res.status(400).json({ error: "Archivo requerido (field: file)" });
    }

    const mode = String(req.query.mode || req.body?.mode || "merge").toLowerCase();
    const allowDelete = mode === "sync";
    const empresaId = req.user?.empresaId ?? 1;

    const sch = prodSchemaOrThrow();

    function getOrCreateCategoryIdByName(sch, name) {
      const { categories } = sch.tables;
      if (!categories) return null;
      const nm = String(name || "").trim();
      if (!nm) return null;

      const info = db.prepare(`PRAGMA table_info('${categories}')`).all();
      const cols = info.map((c) => String(c.name));
      const idCol = cols.find((c) => /(^id$|categoriaid$|categoryid$)/i.test(c)) || cols[0];
      const nameCol = cols.find((c) => /(name|nombre)/i.test(c)) || cols[1] || cols[0];
      const hasEmpresa = cols.map(c => c.toLowerCase()).includes("empresa_id");

      const found = hasEmpresa
        ? db.prepare(`SELECT ${idCol} AS id FROM ${categories} WHERE lower(trim(${nameCol})) = lower(trim(?)) AND empresa_id = ? LIMIT 1`).get(nm, empresaId)
        : db.prepare(`SELECT ${idCol} AS id FROM ${categories} WHERE lower(trim(${nameCol})) = lower(trim(?)) LIMIT 1`).get(nm);

      if (found?.id != null) return String(found.id);

      const ins = hasEmpresa
        ? db.prepare(`INSERT INTO ${categories} (${nameCol}, empresa_id) VALUES (?, ?)`).run(nm, empresaId)
        : db.prepare(`INSERT INTO ${categories} (${nameCol}) VALUES (?)`).run(nm);

      return String(ins.lastInsertRowid);
    }

    const { products } = sch.tables;
    const { prodId, prodName, prodPrice, prodStock, prodCode, prodCat, prodCatName } = sch.cols;

    if (!prodName) return res.status(500).json({ error: "No se detectó columna name en productos" });
    if (!prodId)   return res.status(500).json({ error: "No se detectó columna ID en productos" });

    const T = qid(products);
    const C_ID = qid(prodId);
    const C_NAME = qid(prodName);
    const C_PRICE = prodPrice ? qid(prodPrice) : null;
    const C_STOCK = prodStock ? qid(prodStock) : null;
    const C_CODE = prodCode ? qid(prodCode) : null;
    const C_CAT = prodCat ? qid(prodCat) : null;
    const C_CATNAME = !prodCat && prodCatName ? qid(prodCatName) : null;

    const prodCols   = db.prepare(`PRAGMA table_info(${products})`).all().map(c => c.name.toLowerCase());
    const hasEmpresa = prodCols.includes("empresa_id");

    const wb = XLSX.read(req.file.buffer, { type: "buffer" });
    const sheetName = wb.SheetNames?.[0];
    if (!sheetName) return res.status(400).json({ error: "El Excel está vacío" });

    const ws = wb.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(ws, { defval: "" });
    if (!Array.isArray(rows) || rows.length === 0) {
      return res.status(400).json({ error: "El Excel está vacío" });
    }

    const pick = (r, keys) => {
      for (const k of keys) if (r[k] !== undefined) return r[k];
      return "";
    };

    let updated = 0, inserted = 0, deleted = 0, skipped = 0;
    const errors = [];
    const excelIds = new Set();

    const tx = db.transaction(() => {
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];

        const idRaw = pick(r, ["id", "ID", "Id"]);
        const codeRaw = pick(r, ["code", "CODE", "Codigo", "codigo", "CÓDIGO", "Código"]);
        const nameRaw = pick(r, ["name", "NAME", "Nombre", "nombre"]);
        const priceRaw = pick(r, ["price", "PRICE", "Precio", "precio"]);
        const stockRaw = pick(r, ["stock", "STOCK", "Stock", "stock_actual"]);
        const catIdRaw = pick(r, ["categoryId", "CategoryId", "categoriaId", "catId"]);
        const catNameRaw = pick(r, ["categoryName", "CategoryName", "Categoria", "categoria"]);

        const idStr = String(idRaw).trim();
        const codeStr = String(codeRaw).trim();
        const nameStr = String(nameRaw).trim();

        if (idStr) excelIds.add(idStr);

        const hasId = idStr !== "";
        const hasCode = codeStr !== "";

        const estadoAnterior = (hasId || hasCode)
          ? leerEstadoActualProducto(hasId ? idStr : codeStr)
          : null;

        const sets = [];
        const vals = [];

        if (nameStr) { sets.push(`${C_NAME} = ?`); vals.push(nameStr); }

        if (C_PRICE && String(priceRaw).trim() !== "") {
          const n = Number(String(priceRaw).replace(",", "."));
          if (!Number.isFinite(n) || n < 0) errors.push({ row: i + 2, error: "Precio inválido" });
          else { sets.push(`${C_PRICE} = ?`); vals.push(n); }
        }

        if (C_STOCK && String(stockRaw).trim() !== "") {
          const n = Number(String(stockRaw).replace(",", "."));
          if (!Number.isFinite(n) || n < 0) errors.push({ row: i + 2, error: "Stock inválido" });
          else { sets.push(`${C_STOCK} = ?`); vals.push(Math.trunc(n)); }
        }

        if (C_CODE && codeStr !== "") { sets.push(`${C_CODE} = ?`); vals.push(codeStr); }

        const catNameStr = String(catNameRaw).trim();
        const catIdStr = String(catIdRaw).trim();

        if (C_CAT) {
          let finalCatId = null;
          if (catNameStr) {
            finalCatId = getOrCreateCategoryIdByName(sch, catNameStr);
            if (!finalCatId) errors.push({ row: i + 2, error: "No se pudo resolver categoryName a categoryId" });
          } else if (catIdStr) finalCatId = catIdStr;

          if (finalCatId !== null && String(finalCatId).trim() !== "") {
            sets.push(`${C_CAT} = ?`); vals.push(String(finalCatId).trim());
          }
        } else if (C_CATNAME && catNameStr) {
          sets.push(`${C_CATNAME} = ?`); vals.push(catNameStr);
        }

        if (sets.length === 0) { skipped++; continue; }

        const setSql = sets.join(", ");
        // Update solo dentro de la empresa del admin
        const eWhere = hasEmpresa ? ` AND empresa_id = ${Number(empresaId)}` : "";

        if (hasId) {
          const info = db.prepare(`UPDATE ${T} SET ${setSql} WHERE CAST(${C_ID} AS TEXT) = CAST(? AS TEXT)${eWhere}`).run(...vals, idStr);
          if (info.changes) {
            updated += info.changes;
            const usuario = req.user?.username || req.user?.email || null;
            if (estadoAnterior) {
              const newStock = C_STOCK && String(stockRaw).trim() !== "" ? Math.trunc(Number(String(stockRaw).replace(",", "."))) : undefined;
              const newPrice = C_PRICE && String(priceRaw).trim() !== "" ? Number(String(priceRaw).replace(",", ".")) : undefined;
              const newName  = nameStr || undefined;
              const newCode  = C_CODE && codeStr ? codeStr : undefined;
              if (newStock !== undefined) registrarCambioProducto({ productId: idStr, nombre: estadoAnterior.nombre, codigo: estadoAnterior.codigo, campo: "stock",  anterior: estadoAnterior.stock,  nuevo: newStock, tipo: "excel_import", usuario });
              if (newPrice !== undefined) registrarCambioProducto({ productId: idStr, nombre: estadoAnterior.nombre, codigo: estadoAnterior.codigo, campo: "precio", anterior: estadoAnterior.precio, nuevo: newPrice, tipo: "excel_import", usuario });
              if (newName  !== undefined) registrarCambioProducto({ productId: idStr, nombre: estadoAnterior.nombre, codigo: estadoAnterior.codigo, campo: "nombre", anterior: estadoAnterior.nombre, nuevo: newName,  tipo: "excel_import", usuario });
              if (newCode  !== undefined) registrarCambioProducto({ productId: idStr, nombre: estadoAnterior.nombre, codigo: estadoAnterior.codigo, campo: "codigo", anterior: estadoAnterior.codigo, nuevo: newCode,  tipo: "excel_import", usuario });
            }
            continue;
          }
        } else if (C_CODE && hasCode) {
          const info = db.prepare(`UPDATE ${T} SET ${setSql} WHERE CAST(${C_CODE} AS TEXT) = CAST(? AS TEXT)${eWhere}`).run(...vals, codeStr);
          if (info.changes) {
            updated += info.changes;
            const usuario = req.user?.username || req.user?.email || null;
            if (estadoAnterior) {
              const newStock = C_STOCK && String(stockRaw).trim() !== "" ? Math.trunc(Number(String(stockRaw).replace(",", "."))) : undefined;
              const newPrice = C_PRICE && String(priceRaw).trim() !== "" ? Number(String(priceRaw).replace(",", ".")) : undefined;
              const newName  = nameStr || undefined;
              if (newStock !== undefined) registrarCambioProducto({ productId: codeStr, nombre: estadoAnterior.nombre, codigo: estadoAnterior.codigo, campo: "stock",  anterior: estadoAnterior.stock,  nuevo: newStock, tipo: "excel_import", usuario });
              if (newPrice !== undefined) registrarCambioProducto({ productId: codeStr, nombre: estadoAnterior.nombre, codigo: estadoAnterior.codigo, campo: "precio", anterior: estadoAnterior.precio, nuevo: newPrice, tipo: "excel_import", usuario });
              if (newName  !== undefined) registrarCambioProducto({ productId: codeStr, nombre: estadoAnterior.nombre, codigo: estadoAnterior.codigo, campo: "nombre", anterior: estadoAnterior.nombre, nuevo: newName,  tipo: "excel_import", usuario });
            }
            continue;
          }
        } else { skipped++; continue; }

        if (!nameStr) { skipped++; errors.push({ row: i + 2, error: "No existe y falta name para crear" }); continue; }

        const cols = [C_NAME];
        const ivals = [nameStr];

        if (C_CAT) {
          let finalCatId = null;
          if (catNameStr) finalCatId = getOrCreateCategoryIdByName(sch, catNameStr);
          else if (catIdStr) finalCatId = catIdStr;
          if (finalCatId !== null && String(finalCatId).trim() !== "") { cols.push(C_CAT); ivals.push(String(finalCatId).trim()); }
        } else if (C_CATNAME && catNameStr) { cols.push(C_CATNAME); ivals.push(catNameStr); }

        if (C_CODE && codeStr !== "") { cols.push(C_CODE); ivals.push(codeStr); }

        if (C_PRICE && String(priceRaw).trim() !== "") {
          const n = Number(String(priceRaw).replace(",", "."));
          if (Number.isFinite(n) && n >= 0) { cols.push(C_PRICE); ivals.push(n); }
        }

        if (C_STOCK && String(stockRaw).trim() !== "") {
          const n = Number(String(stockRaw).replace(",", "."));
          if (Number.isFinite(n) && n >= 0) { cols.push(C_STOCK); ivals.push(Math.trunc(n)); }
        }

        // empresa_id en inserts del import
        if (hasEmpresa) { cols.push('"empresa_id"'); ivals.push(Number(empresaId)); }

        const placeholders = cols.map(() => "?").join(", ");
        const ins = db.prepare(`INSERT INTO ${T} (${cols.join(", ")}) VALUES (${placeholders})`).run(...ivals);

        if (ins.changes) {
          inserted += ins.changes;
          const usuarioImp = req.user?.username || req.user?.email || null;
          const newInsId = String(ins.lastInsertRowid);
          if (C_STOCK && String(stockRaw).trim() !== "") {
            const nSt = Math.trunc(Number(String(stockRaw).replace(",", ".")));
            if (Number.isFinite(nSt) && nSt >= 0) registrarCambioProducto({ productId: newInsId, nombre: nameStr, codigo: codeStr || null, campo: "stock",  anterior: null, nuevo: nSt, tipo: "producto_creado", usuario: usuarioImp });
          }
          if (C_PRICE && String(priceRaw).trim() !== "") {
            const nPr = Number(String(priceRaw).replace(",", "."));
            if (Number.isFinite(nPr) && nPr >= 0) registrarCambioProducto({ productId: newInsId, nombre: nameStr, codigo: codeStr || null, campo: "precio", anterior: null, nuevo: nPr, tipo: "producto_creado", usuario: usuarioImp });
          }
          if (allowDelete) excelIds.add(newInsId);
        } else skipped++;
      }

      if (allowDelete) {
        if (excelIds.size === 0) {
          errors.push({ row: 1, error: "SYNC requiere columna id en el Excel (para borrar con seguridad)" });
        } else {
          const eWhere = hasEmpresa ? `WHERE empresa_id = ${Number(empresaId)}` : "";
          const all = db.prepare(`SELECT ${C_ID} AS id FROM ${T} ${eWhere}`).all();
          const delWhere = hasEmpresa ? ` AND empresa_id = ${Number(empresaId)}` : "";
          const del = db.prepare(`DELETE FROM ${T} WHERE CAST(${C_ID} AS TEXT) = CAST(? AS TEXT)${delWhere}`);
          for (const r of all) {
            const id = String(r.id);
            if (!excelIds.has(id)) { const info = del.run(id); deleted += info.changes || 0; }
          }
        }
      }
    });

    tx();

    return res.json({ ok: true, mode, totalRows: rows.length, updated, inserted, deleted, skipped, errors: errors.slice(0, 50) });
  } catch (e) {
    console.error("POST /admin/products/import error:", e);
    return res.status(500).json({ error: e?.message || "No se pudo importar el Excel" });
  }
});

/* =========================
   CRUD Productos
   ========================= */

router.get("/products/:id", mustBeAdmin, (req, res, next) => {
  // "/products/history" está más abajo: sin esto, "history" se tomaba como un id.
  if (req.params.id === "history") return next();
  const id = req.params.id;
  try {
    const row = adminGetProductById(id, req.user?.empresaId ?? 1);
    if (!row) return res.status(404).json({ error: "Producto no encontrado" });
    res.json(row);
  } catch {
    res.status(500).json({ error: "Error al obtener el producto" });
  }
});

/**
 * Traduce el choque de código repetido a algo que se entienda.
 *
 * SQLite contesta "UNIQUE constraint failed: Productos.Code, Productos.empresa_id",
 * que no le dice nada a quien está cargando un insumo. Acá se busca cuál es el
 * insumo que ya tiene ese código y se devuelve con nombre y apellido.
 *
 * @returns true si ya contestó; false si el error era otro.
 */
function avisarCodigoRepetido(e, res, { codigo, empresaId, excluirId = null }) {
  const msg = String(e?.message || "");
  if (!/UNIQUE constraint failed/i.test(msg) || !/\.code/i.test(msg)) return false;

  let duenio = null;
  try {
    const sch = discoverCatalogSchema();
    if (sch?.ok && sch.cols.prodCode) {
      const { products } = sch.tables;
      const { prodId, prodName, prodCode } = sch.cols;
      duenio = db.prepare(
        `SELECT ${prodId} AS id, ${prodName} AS nombre FROM ${products}
         WHERE TRIM(${prodCode}) = TRIM(?) AND empresa_id = ?
           ${excluirId ? `AND ${prodId} <> ?` : ""} LIMIT 1`
      ).get(...[String(codigo ?? ""), Number(empresaId ?? 1), ...(excluirId ? [excluirId] : [])]);
    }
  } catch { /* si no se puede averiguar, igual avisamos del código */ }

  res.status(409).json({
    error: duenio
      ? `El código ${codigo} ya lo usa "${duenio.nombre}". Poné otro código o editá ese insumo.`
      : `Ya hay un insumo con el código ${codigo}. Poné otro.`,
    codigo: String(codigo ?? ""),
    productoExistente: duenio || null,
  });
  return true;
}
function avisarBarraRepetido(e, res, { codigoBarra, empresaId}){
  const msg = String(e?.message || "");
  if (!/UNIQUE constraint failed/i.test(msg) || !/codigo_barra/i.test(msg)) return false;

  const codigo = String(codigoBarra ?? "").trim();
  let duenio = null;
  try{
    duenio = db.prepare(
      `SELECT ProductName AS nombre FROM Productos
        WHERE codigo_barra = ? AND empresa_id = ? LIMIT 1`
    ).get(codigo, Number(empresaId));
  } catch {}
  res.status(409).json({
    error: duenio 
    ? `El código de barras ${codigo} ya lo tiene "${duenio.nombre}". Escaneá ese insumo para editarlo.`
    : `Ese código de barras ya lo tiene otro insumo.`,
    codigoBarra: codigo,
  });
  return true;
}
router.post("/products", mustBeAdmin, (req, res) => {
  try {
    const sch = prodSchemaOrThrow();
    const { products } = sch.tables;
    const { prodName, prodPrice, prodStock, prodCode, prodCat, prodCatName } = sch.cols;

    const T        = qid(products);
    const C_NAME   = qid(prodName);
    const C_PRICE  = prodPrice  ? qid(prodPrice)  : null;
    const C_STOCK  = prodStock  ? qid(prodStock)  : null;
    const C_CODE   = prodCode   ? qid(prodCode)   : null;
    const C_CAT    = prodCat    ? qid(prodCat)    : null;
    const C_CATNAME= !prodCat && prodCatName ? qid(prodCatName) : null;

    const name = String(req.body?.name ?? "").trim();
    if (!name) return res.status(400).json({ error: "name es requerido" });

    const cols = [C_NAME];
    const vals = [name];

    if (C_PRICE && req.body?.price !== undefined) {
      cols.push(C_PRICE);
      vals.push(req.body.price === "" || req.body.price === null ? null : Number(req.body.price));
    }
    if (C_STOCK && req.body?.stock !== undefined) {
      cols.push(C_STOCK);
      vals.push(req.body.stock === "" || req.body.stock === null ? null : Number(req.body.stock));
    }
    if (C_CODE && req.body?.code !== undefined) {
      cols.push(C_CODE);
      vals.push(req.body.code === "" || req.body.code === null ? null : String(req.body.code));
    }
    if (C_CAT) {
      const catId = req.body?.catId !== undefined ? req.body.catId : req.body?.categoryId;
      if (catId !== undefined) { cols.push(C_CAT); vals.push(catId === "" || catId === null ? null : catId); }
    } else if (C_CATNAME && req.body?.categoryName !== undefined) {
      cols.push(C_CATNAME);
      vals.push(String(req.body.categoryName ?? "").trim() || null);
    }
    if (req.body?.imageUrl !== undefined) {
      cols.push('"image_url"');
      vals.push(String(req.body.imageUrl ?? "").trim() || null);
    }

    // empresa_id
    const prodCols   = db.prepare(`PRAGMA table_info(${products})`).all().map(c => c.name.toLowerCase());
    const hasEmpresa = prodCols.includes("empresa_id");
    if (hasEmpresa) {
      const empresaId = req.user?.empresaId ?? 1;
      cols.push('"empresa_id"');
      vals.push(Number(empresaId));
    }
    if (req.body?.codigoBarra !== undefined && prodCols.includes("codigo_barra")){
      cols.push('"codigo_barra"');
      vals.push(String(req.body.codigoBarra ?? "").trim() || null);
    }
    if (req.body?.retornable !== undefined && prodCols.includes("retornable")) {
      cols.push('"retornable"'); vals.push(req.body.retornable ? 1 : 0);
    }
    if (req.body?.retornable && req.body?.computaSiempre && prodCols.includes("computa_siempre_desde")) {
      cols.push('"computa_siempre_desde"'); vals.push(new Date().toISOString().slice(0, 19).replace("T", " "));
    }
    let marcaUnidad;
    try { marcaUnidad = asignacionMarcaUnidad(db, { empresaId: req.user?.empresaId ?? 1, body: req.body }); }
    catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
    for (const [col, v] of Object.entries(marcaUnidad)) { cols.push(`"${col}"`); vals.push(v); }
    const placeholders = cols.map(() => "?").join(", ");
    const info = db.prepare(`INSERT INTO ${T} (${cols.join(", ")}) VALUES (${placeholders})`).run(...vals);
    res.status(201).json({ ok: true, id: info.lastInsertRowid });
  } catch (e) {
    if (avisarBarraRepetido(e, res, {
      codigoBarra: req.body?.codigoBarra, empresaId: req.user?.empresaId ?? 1,
    })) return;
    if (avisarCodigoRepetido(e, res, {
      codigo: req.body?.code, empresaId: req.user?.empresaId ?? 1,
    })) return;
    console.error("POST /admin/products error:", e?.message || e);
    res.status(500).json({ error: "No se pudo crear el producto" });
  }
});

router.put("/products/:id", mustBeAdmin, (req, res) => {
  try {
    const sch = prodSchemaOrThrow();
    const { products } = sch.tables;
    const { prodId, prodName, prodPrice, prodStock, prodCode, prodCat, prodCatName } = sch.cols;

    const T = qid(products);
    const C_ID = qid(prodId);
    const C_NAME = qid(prodName);
    const C_PRICE = prodPrice ? qid(prodPrice) : null;
    const C_STOCK = prodStock ? qid(prodStock) : null;
    const C_CODE = prodCode ? qid(prodCode) : null;
    const C_CAT = prodCat ? qid(prodCat) : null;
    const C_CATNAME = !prodCat && prodCatName ? qid(prodCatName) : null;

    const id = req.params.id;
    const empresaId = req.user?.empresaId ?? 1;
    const prodCols = db.prepare(`PRAGMA table_info(${T})`).all().map(c => c.name.toLowerCase());
    const hasEmpresa = prodCols.includes("empresa_id");
    if (hasEmpresa) {
      const owner = db.prepare(`SELECT empresa_id FROM ${T} WHERE CAST(${C_ID} AS TEXT) = CAST(? AS TEXT)`).get(id);
      if (!owner) return res.status(404).json({ error: "Producto no encontrado" });
      if (Number(owner.empresa_id) !== Number(empresaId)) return res.status(404).json({ error: "Producto no encontrado" });
    }

    const estadoAntes = leerEstadoActualProducto(id);
    let ajuste = null;
    const stockPedido = req.body?.stock === "" ? 0 : req.body?.stock;
    if (C_STOCK && stockPedido != null &&
      Number(stockPedido) != Number(estadoAntes?.stock ?? 0)){
        ajuste = leerMotivoAjuste(req.body);
        if (ajuste.error) return res.status(400).json({ error : ajuste.error});
      }

    const sets = [];
    const vals = [];

    if (req.body?.name !== undefined) { sets.push(`${C_NAME} = ?`); vals.push(String(req.body.name ?? "")); }
    if (C_PRICE && req.body?.price !== undefined) {
      let v = req.body.price; if (v === "") v = 0; v = v === null ? null : Number(v);
      sets.push(`${C_PRICE} = ?`); vals.push(v);
    }
    if (C_STOCK && req.body?.stock !== undefined) {
      let v = req.body.stock; if (v === "") v = 0; v = v === null ? null : Number(v);
      sets.push(`${C_STOCK} = ?`); vals.push(v);
    }
    if (C_CODE && req.body?.code !== undefined) {
      const v = req.body.code === null ? null : String(req.body.code ?? "");
      sets.push(`${C_CODE} = ?`); vals.push(v);
    }
    if (C_CAT && (req.body?.catId !== undefined || req.body?.categoryId !== undefined)) {
      const v = req.body.catId !== undefined ? req.body.catId : req.body.categoryId;
      sets.push(`${C_CAT} = ?`); vals.push(v === "" || v === null ? null : v);
    } else if (!C_CAT && C_CATNAME && req.body?.categoryName !== undefined) {
      sets.push(`${C_CATNAME} = ?`); vals.push(String(req.body.categoryName ?? "").trim() || null);
    }
    // Va y vuelve entero (tacho, contenedor): al devolverlo suma stock pero no
    // se le descuenta el consumo al servicio, porque lo usó igual.
    if (req.body?.retornable !== undefined && prodCols.includes("retornable")) {
      sets.push(`"retornable" = ?`); vals.push(req.body.retornable ? 1 : 0);
    }
    // Contenedor: se computa aunque vuelva, sólo para pedidos desde que se marca
    // (lo ya hecho no cambia). Desmarcar lo vuelve a "sólo lo que no vuelve".
    if (req.body?.computaSiempre !== undefined && prodCols.includes("computa_siempre_desde")) {
      const marcar = !!req.body.computaSiempre && req.body.retornable !== false;
      sets.push(`"computa_siempre_desde" = CASE WHEN ? THEN COALESCE("computa_siempre_desde", datetime('now')) ELSE NULL END`);
      vals.push(marcar ? 1 : 0);
    }
    if (req.body?.codigoBarra !== undefined && prodCols.includes("codigo_barra")){
      sets.push(`"codigo_barra" = ?`);
      vals.push(String(req.body.codigoBarra ?? "").trim() || null);
    }
    try {
      const mu = asignacionMarcaUnidad(db, { empresaId, body: req.body, productoId: id });
      for (const [col, v] of Object.entries(mu)) { sets.push(`"${col}" = ?`); vals.push(v); }
    } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
    if (req.body?.imageUrl !== undefined) {
      const iu = String(req.body.imageUrl ?? "").trim();
      if (iu && iu !== "undefined" && iu !== "null") {
        sets.push(`"image_url" = ?`); vals.push(iu);
      } else if (iu === "") {
        sets.push(`"image_url" = ?`); vals.push(null);
      }
    }
    if (!sets.length) return res.status(400).json({ error: "Nada para actualizar" });

    const info = db.prepare(`UPDATE ${T} SET ${sets.join(", ")} WHERE CAST(${C_ID} AS TEXT) = CAST(? AS TEXT)`).run(...vals, id);
    if (!info.changes) return res.status(404).json({ error: "Producto no encontrado" });

    const usuario = req.user?.username || req.user?.email || null;
    const tipo = req.body?.stock !== undefined && req.body?.name === undefined && req.body?.price === undefined ? "stock_edit" : "manual_edit";
    if (estadoAntes) {
      if (req.body?.stock !== undefined)  registrarCambioProducto({ productId: id, nombre: estadoAntes.nombre, codigo: estadoAntes.codigo, campo: "stock",  anterior: estadoAntes.stock,  nuevo: req.body.stock  === "" ? 0 : Number(req.body.stock),  tipo, usuario, motivo: ajuste?.motivo, observacion: ajuste?.observacion });
      if (req.body?.price !== undefined)  registrarCambioProducto({ productId: id, nombre: estadoAntes.nombre, codigo: estadoAntes.codigo, campo: "precio", anterior: estadoAntes.precio, nuevo: req.body.price  === "" ? 0 : Number(req.body.price),  tipo, usuario });
      if (req.body?.name  !== undefined)  registrarCambioProducto({ productId: id, nombre: estadoAntes.nombre, codigo: estadoAntes.codigo, campo: "nombre", anterior: estadoAntes.nombre, nuevo: String(req.body.name).trim(), tipo, usuario });
      if (req.body?.code  !== undefined)  registrarCambioProducto({ productId: id, nombre: estadoAntes.nombre, codigo: estadoAntes.codigo, campo: "codigo", anterior: estadoAntes.codigo, nuevo: String(req.body.code ?? ""), tipo, usuario });
    }

    const updated = db.prepare(`
        SELECT ${C_ID} AS id, ${C_NAME} AS name
               ${C_CODE ? `, ${C_CODE} AS code` : ""}
               ${C_PRICE ? `, ${C_PRICE} AS price` : ""}
               ${C_STOCK ? `, ${C_STOCK} AS stock` : ""}
        FROM ${T} WHERE CAST(${C_ID} AS TEXT) = CAST(? AS TEXT) LIMIT 1
      `).get(id);

    res.json({ ok: true, product: updated });
  } catch (e) {
     if (avisarBarraRepetido(e, res, {
      codigoBarra: req.body?.codigoBarra, empresaId: req.user?.empresaId ?? 1,
    })) return;
    if (avisarCodigoRepetido(e, res, {
      codigo: req.body?.code, empresaId: req.user?.empresaId ?? 1, excluirId: req.params?.id,
    })) return;
    res.status(500).json({ error: "No se pudo actualizar" });
  }
});

router.delete("/products/:id", mustBeAdmin, (req, res) => {
  try {
    const sch = prodSchemaOrThrow();
    const { products } = sch.tables;
    const { prodId } = sch.cols;
    const T = qid(products);
    const C_ID = qid(prodId);
    const id = req.params.id;
    const empresaId = req.user?.empresaId ?? 1;
    const prodCols = db.prepare(`PRAGMA table_info(${T})`).all().map(c => c.name.toLowerCase());
    const hasEmpresa = prodCols.includes("empresa_id");
    if (hasEmpresa) {
      const owner = db.prepare(`SELECT empresa_id FROM ${T} WHERE CAST(${C_ID} AS TEXT) = CAST(? AS TEXT)`).get(id);
      if (!owner || Number(owner.empresa_id) !== Number(empresaId)) return res.status(404).json({ error: "Producto no encontrado" });
    }

    const info = db.prepare(`DELETE FROM ${T} WHERE CAST(${C_ID} AS TEXT) = CAST(? AS TEXT)`).run(id);
    if (!info.changes) return res.status(404).json({ error: "Producto no encontrado" });
    // Su rubro no se va solo (producto_rubro no tiene clave foránea) y un rubro
    // apuntando a un insumo borrado hacía fallar la regla de todos los servicios.
    try {
      db.prepare(`DELETE FROM producto_rubro WHERE CAST(product_id AS TEXT) = CAST(? AS TEXT)`).run(String(id));
      db.prepare(`DELETE FROM servicio_excepciones WHERE CAST(product_id AS TEXT) = CAST(? AS TEXT)`).run(String(id));
    } catch (e) {
      console.warn("[products delete] no se pudo limpiar el rubro del insumo:", e?.message || e);
    }
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "No se pudo eliminar" });
  }
});


/* =========================
   IncomingStock
   ========================= */

// IncomingStock no tiene empresa_id propio: la propiedad se deriva del
// product_id al que apunta cada fila (Productos.empresa_id).
function productBelongsToEmpresa(productId, empresaId) {
  const row = db.prepare(`SELECT empresa_id FROM Productos WHERE CAST(ProductID AS TEXT) = CAST(? AS TEXT)`).get(productId);
  return !!row && Number(row.empresa_id) === Number(empresaId);
}
function incomingBelongsToEmpresa(incomingId, empresaId) {
  const row = db.prepare(`
    SELECT p.empresa_id
    FROM IncomingStock i
    JOIN Productos p ON CAST(p.ProductID AS TEXT) = CAST(i.product_id AS TEXT)
    WHERE i.id = ?
  `).get(incomingId);
  return !!row && Number(row.empresa_id) === Number(empresaId);
}
function listIncomingForProduct(productId) {
  return db.prepare(`SELECT id, product_id, qty, eta FROM IncomingStock WHERE CAST(product_id AS TEXT) = CAST(? AS TEXT) ORDER BY datetime(eta)`).all(productId);
}
function createIncomingForProduct(productId, qty, eta) {
  const info = db.prepare(`INSERT INTO IncomingStock (product_id, qty, eta) VALUES (?, ?, ?)`).run(productId, Math.round(qty), eta);
  return db.prepare(`SELECT id, product_id, qty, eta FROM IncomingStock WHERE id = ?`).get(info.lastInsertRowid);
}
function deleteIncomingById(id) {
  const info = db.prepare(`DELETE FROM IncomingStock WHERE id = ?`).run(id);
  return info.changes > 0;
}
function confirmIncomingById(id) {
  const row = db.prepare(`SELECT id, product_id, qty, eta FROM IncomingStock WHERE id = ?`).get(id);
  if (!row) return null;

  const sch = prodSchemaOrThrow();
  const { products } = sch.tables;
  const { prodId, prodStock } = sch.cols;
  if (!prodStock) throw new Error("La tabla de productos no tiene columna de stock");

  const T = qid(products);
  const C_ID = qid(prodId);
  const C_STOCK = qid(prodStock);

  const tx = db.transaction(() => {
    db.prepare(`UPDATE ${T} SET ${C_STOCK} = COALESCE(${C_STOCK},0) + ? WHERE CAST(${C_ID} AS TEXT) = CAST(? AS TEXT)`).run(row.qty, row.product_id);
    db.prepare(`DELETE FROM IncomingStock WHERE id = ?`).run(id);
  });
  tx();

  const updated = db.prepare(`SELECT ${C_ID} AS id, ${C_STOCK} AS stock FROM ${T} WHERE CAST(${C_ID} AS TEXT) = CAST(? AS TEXT) LIMIT 1`).get(row.product_id);
  return { incoming: row, product: updated };
}

router.get("/products/:id/incoming", mustBeAdmin, (req, res) => {
  try {
    const pid = String(req.params.id || "").trim();
    if (!pid) return res.status(400).json({ error: "id de producto requerido" });
    if (!productBelongsToEmpresa(pid, req.user?.empresaId ?? 1)) return res.status(404).json({ error: "Producto no encontrado" });
    res.json(listIncomingForProduct(pid));
  } catch (e) {
    console.error("GET /admin/products/:id/incoming error:", e);
    res.status(500).json({ error: "No se pudieron leer los ingresos futuros" });
  }
});

router.post("/products/:id/incoming", mustBeAdmin, (req, res) => {
  try {
    const pid = String(req.params.id || "").trim();
    if (!pid) return res.status(400).json({ error: "id de producto requerido" });
    if (!productBelongsToEmpresa(pid, req.user?.empresaId ?? 1)) return res.status(404).json({ error: "Producto no encontrado" });
    const qty = Number(req.body?.qty ?? req.body?.cantidad);
    if (!Number.isFinite(qty) || qty <= 0) return res.status(400).json({ error: "Cantidad inválida" });
    let eta = String(req.body?.eta || "").trim();
    if (!eta) return res.status(400).json({ error: "Fecha (eta) requerida" });
    if (/^\d{4}-\d{2}-\d{2}$/.test(eta)) eta = eta + " 00:00:00";
    res.status(201).json(createIncomingForProduct(pid, qty, eta));
  } catch (e) {
    console.error("POST /admin/products/:id/incoming error:", e);
    res.status(500).json({ error: "No se pudo crear el ingreso futuro" });
  }
});

router.get("/products/:id/roles", mustBeAdmin, (req, res) => {
  try {
    const id = String(req.params.id);
    const rows = db.prepare(`SELECT role FROM ProductRoleVisibility WHERE CAST(product_id AS TEXT) = CAST(? AS TEXT)`).all(id);
    res.json(rows.map(r => r.role));
  } catch (e) {
    console.error("GET /admin/products/:id/roles", e);
    res.status(500).json({ error: "No se pudieron cargar los roles" });
  }
});

router.put("/products/:id/roles", mustBeAdmin, (req, res) => {
  try {
    const id = String(req.params.id || "").trim();
    if (!id) return res.status(400).json({ error: "id de producto requerido" });

    const empresaId = req.user?.empresaId ?? 1;
    const owner = db.prepare(`SELECT empresa_id FROM Productos WHERE CAST(ProductID AS TEXT) = CAST(? AS TEXT)`).get(id);
    if (!owner || Number(owner.empresa_id) !== Number(empresaId)) return res.status(404).json({ error: "Producto no encontrado" });

    const rolesRaw = req.body?.roles ?? req.body?.visibleRoles ?? [];
    const roles = Array.isArray(rolesRaw) ? rolesRaw.map((r) => String(r).toLowerCase().trim()).filter(Boolean) : [];
    const allowed = new Set(["administrativo", "supervisor", "admin"]);
    const clean = roles.filter((r) => allowed.has(r));
    if (!clean.length) return res.status(400).json({ error: "roles requerido (array) con valores: administrativo | supervisor | admin" });

    const tx = db.transaction(() => {
      db.prepare(`DELETE FROM ProductRoleVisibility WHERE CAST(product_id AS TEXT) = CAST(? AS TEXT)`).run(id);
      const ins = db.prepare(`INSERT INTO ProductRoleVisibility (product_id, role) VALUES (?, ?)`);
      for (const role of clean) ins.run(id, role);
    });
    tx();
    res.json({ ok: true });
  } catch (e) {
    console.error("PUT /admin/products/:id/roles", e);
    res.status(500).json({ error: "No se pudieron actualizar los roles" });
  }
});

router.delete("/incoming/:incomingId", mustBeAdmin, (req, res) => {
  try {
    const id = Number(req.params.incomingId);
    if (!id) return res.status(400).json({ error: "id inválido" });
    if (!incomingBelongsToEmpresa(id, req.user?.empresaId ?? 1)) return res.status(404).json({ error: "Ingreso no encontrado" });
    if (!deleteIncomingById(id)) return res.status(404).json({ error: "Ingreso no encontrado" });
    res.json({ ok: true });
  } catch (e) {
    console.error("DELETE /admin/incoming/:incomingId error:", e);
    res.status(500).json({ error: "No se pudo borrar el ingreso" });
  }
});

router.post("/incoming/:incomingId/confirm", mustBeAdmin, (req, res) => {
  try {
    const id = Number(req.params.incomingId);
    if (!id) return res.status(400).json({ error: "id inválido" });
    if (!incomingBelongsToEmpresa(id, req.user?.empresaId ?? 1)) return res.status(404).json({ error: "Ingreso no encontrado" });
    const result = confirmIncomingById(id);
    if (!result) return res.status(404).json({ error: "Ingreso no encontrado" });
    res.json({ ok: true, incoming: result.incoming, product: result.product });
  } catch (e) {
    console.error("POST /admin/incoming/:incomingId/confirm error:", e);
    res.status(500).json({ error: "No se pudo confirmar el ingreso" });
  }
});

router.get("/incoming-stock", mustBeAdmin, (req, res) => {
  try {
    const pid = String(req.query.productId || "").trim();
    if (!pid) return res.status(400).json({ error: "productId requerido" });
    if (!productBelongsToEmpresa(pid, req.user?.empresaId ?? 1)) return res.status(404).json({ error: "Producto no encontrado" });
    res.json(listIncomingForProduct(pid));
  } catch (e) {
    console.error("GET /admin/incoming-stock error:", e);
    res.status(500).json({ error: "No se pudieron leer los ingresos futuros" });
  }
});

router.get("/incoming-stock/:productId", mustBeAdmin, (req, res) => {
  try {
    const pid = String(req.params.productId || "").trim();
    if (!pid) return res.status(400).json({ error: "productId requerido" });
    if (!productBelongsToEmpresa(pid, req.user?.empresaId ?? 1)) return res.status(404).json({ error: "Producto no encontrado" });
    res.json(listIncomingForProduct(pid));
  } catch (e) {
    console.error("GET /admin/incoming-stock/:productId error:", e);
    res.status(500).json({ error: "No se pudieron leer los ingresos futuros" });
  }
});

router.post("/incoming-stock", mustBeAdmin, (req, res) => {
  try {
    const pid = String(req.body?.productId || "").trim();
    if (!pid) return res.status(400).json({ error: "productId requerido" });
    if (!productBelongsToEmpresa(pid, req.user?.empresaId ?? 1)) return res.status(404).json({ error: "Producto no encontrado" });
    const qty = Number(req.body?.qty ?? req.body?.cantidad);
    if (!Number.isFinite(qty) || qty <= 0) return res.status(400).json({ error: "Cantidad inválida" });
    let eta = String(req.body?.eta || "").trim();
    if (!eta) return res.status(400).json({ error: "Fecha (eta) requerida" });
    if (/^\d{4}-\d{2}-\d{2}$/.test(eta)) eta = eta + " 00:00:00";
    res.status(201).json(createIncomingForProduct(pid, qty, eta));
  } catch (e) {
    console.error("POST /admin/incoming-stock error:", e);
    res.status(500).json({ error: "No se pudo crear el ingreso futuro" });
  }
});

/* =========================
   Pedidos (admin)
   ========================= */

router.get("/orders", mustBeAdmin, (req, res) => {
  try {
    const empresaId = req.user?.empresaId ?? 1;
    const cols = db.prepare("PRAGMA table_info(Pedidos)").all().map(c => c.name.toLowerCase());
    const hasEmpresa = cols.includes("empresa_id");
    const eFilter = hasEmpresa ? `WHERE empresa_id = ${Number(empresaId)}` : "";

    const rows = db.prepare(`
      SELECT PedidoID AS id, EmpleadoID AS empleadoId, Rol AS rol, Total AS total, Fecha AS fecha,
        COALESCE(Remito, RemitoNumero, Remito_Numero, Numero_Remito, NroRemito) AS remito
      FROM Pedidos ${eFilter ? eFilter + " AND" : "WHERE"} deleted_at IS NULL ORDER BY PedidoID DESC LIMIT 200
    `).all();

    const enriched = rows.map((row) => ({
      ...row,
      empleadoNombre: row.empleadoId ? getEmployeeDisplayName(row.empleadoId) : "",
      remitoDisplay: row.remito ? String(row.remito) : "-",
    }));
    res.json(enriched);
  } catch {
    res.status(500).json({ error: "Error al listar pedidos" });
  }
});

/**
 * Listado detallado de pedidos: fecha y hora, servicio, e insumos con cantidad,
 * precio y subtotal. Es el contrato que después va a consumir la API externa,
 * así que la forma de la respuesta se mantiene estable y explícita.
 *
 * Query params (todos opcionales):
 *   desde, hasta  aaaa-mm-dd, inclusive, interpretados como DÍA ARGENTINO
 *   servicioId    filtra por servicio
 *   q             busca en nombre de servicio, nota, o nombre/código de insumo
 *   estado        "abierto" | "cerrado"
 *   sinServicio   "1" para traer sólo los que no tienen servicio (administrativos)
 *   page, limit   paginado; limit máximo 500
 */
router.get("/pedidos", mustBeAdmin, (req, res) => {
  try {
    const empresaId = Number(req.user?.empresaId ?? 1);

    const page  = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 50));
    const offset = (page - 1) * limit;

    // Los pedidos recién cuentan cuando quedan contabilizados: administrativos al
    // crearse, y los de supervisor recién al marcarse retirado (ahí se toma el
    // detalle final del remito). Antes de eso no aparecen en admin.
    const where = ["p.deleted_at IS NULL", "p.empresa_id = @empresaId", "p.contabilizado_at IS NOT NULL"];
    const params = { empresaId, limit, offset };

    // Argentina es UTC-3, así que el día local arranca a las 03:00 UTC. Comparar
    // contra el string crudo daría mal para los pedidos hechos después de las 21.
    const dia = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "").trim()) ? String(v).trim() : null);
    const desde = dia(req.query.desde);
    const hasta = dia(req.query.hasta);
    if (desde) { where.push("p.Fecha >= @desdeUtc"); params.desdeUtc = `${desde} 03:00:00`; }
    if (hasta) {
      // fin del día argentino = 03:00 UTC del día siguiente
      const d = new Date(`${hasta}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + 1);
      params.hastaUtc = `${d.toISOString().slice(0, 10)} 03:00:00`;
      where.push("p.Fecha < @hastaUtc");
    }

    if (req.query.servicioId) { where.push("p.ServicioID = @servicioId"); params.servicioId = Number(req.query.servicioId); }
    if (String(req.query.sinServicio) === "1") where.push("p.ServicioID IS NULL");

    const estado = String(req.query.estado || "").toLowerCase();
    if (estado === "cerrado") where.push("(p.closedat IS NOT NULL OR LOWER(COALESCE(p.Status,'')) = 'closed')");
    if (estado === "abierto") where.push("(p.closedat IS NULL AND LOWER(COALESCE(p.Status,'')) <> 'closed')");

    // Búsqueda: antes sólo miraba servicio, nota e insumos, así que buscar por
    // número de pedido o por el nombre de quien lo pidió no devolvía nada.
    // Ahora cubre todo y es insensible a mayúsculas y acentos.
    const q = String(req.query.q || "").trim();
    if (q.length >= 1) {
      params.q = `%${normalizarBusqueda(q)}%`;
      const campos = [
        sinAcentosSql("s.ServicioNombre"),
        sinAcentosSql("p.Nota"),
        sinAcentosSql("e.Nombre"),
        sinAcentosSql("e.Apellido"),
        sinAcentosSql("e.Nombre || ' ' || e.Apellido"),
        sinAcentosSql("e.Apellido || ' ' || e.Nombre"),
        sinAcentosSql("e.username"),
        sinAcentosSql("p.Rol"),
      ].map((c) => `${c} LIKE @q`);

      // Número de pedido: sirve "808", "0000808" y "#0000808".
      const soloDigitos = q.replace(/[^\d]/g, "");
      if (soloDigitos) {
        params.qNum = `%${soloDigitos.replace(/^0+/, "") || "0"}%`;
        params.qNumPad = `%${soloDigitos}%`;
        campos.push(`CAST(p.PedidoID AS TEXT) LIKE @qNum`);
        campos.push(`printf('%07d', p.PedidoID) LIKE @qNumPad`);
      }

      // Insumos del pedido (nombre o código)
      campos.push(`EXISTS (SELECT 1 FROM PedidoItems i WHERE i.PedidoID = p.PedidoID
        AND (${sinAcentosSql("i.Nombre")} LIKE @q OR ${sinAcentosSql("i.Codigo")} LIKE @q))`);

      where.push(`(${campos.join(" OR ")})`);
    }

    // Filtro de control interno: sin controlar / controlados / todos.
    const control = String(req.query.control || "").toLowerCase();
    if (control === "si")  where.push("p.controlado_at IS NOT NULL");
    if (control === "no")  where.push("p.controlado_at IS NULL");

    const whereSql = `WHERE ${where.join(" AND ")}`;
    // Se suma Empleados para poder buscar por el nombre de quien pidió.
    const fromSql  = `FROM Pedidos p
      LEFT JOIN Servicios s ON s.ServiciosID = p.ServicioID
      LEFT JOIN Empleados e ON e.EmpleadosID = p.EmpleadoID`;

    // "Último movimiento" del pedido: se retiró > se cerró > se creó. Sirve para
    // ordenar por cuándo se terminó y no por cuándo se pidió (un pedido del 10
    // que se cerró el 12 aparece en el 12).
    const ULTIMO_MOV = `COALESCE(p.retiro_at, p.closedat, p.Fecha)`;
    const orden = String(req.query.orden || "").toLowerCase() === "movimiento"
      ? `${ULTIMO_MOV} DESC, p.PedidoID DESC`
      : `p.Fecha DESC, p.PedidoID DESC`;

    const { total } = db.prepare(`SELECT COUNT(*) AS total ${fromSql} ${whereSql}`).get(params);

    const rows = db.prepare(`
      SELECT p.PedidoID AS id, p.Fecha AS fecha, p.Total AS total, p.Rol AS rol,
             p.Nota AS nota, p.EmpleadoID AS empleadoId, p.Status AS status,
             p.closedat AS closedAt, p.retiro_at AS retiroAt,
             p.controlado_at AS controladoAt, p.controlado_por AS controladoPor,
             p.control_nota AS controlNota,
             ${ULTIMO_MOV} AS ultimoMovimiento,
             p.ServicioID AS servicioId, s.ServicioNombre AS servicioNombre
      ${fromSql} ${whereSql}
      ORDER BY ${orden}
      LIMIT @limit OFFSET @offset
    `).all(params);

    // Se lee de la vista neta: cantidad y subtotal ya vienen descontando las
    // devoluciones APROBADAS, pero se expone también lo pedido y lo devuelto
    // para que quede trazable por qué el número cambió.
    const netos = netosDePedidos(rows.map((r) => r.id));

    const pedidos = rows.map((r) => {
      const neto = netos.get(Number(r.id));
      const items = neto.items.map((i) => ({
        productoId: Number(i.productoId || 0),
        codigo: i.codigo || null,
        nombre: i.nombre || "",
        cantidad: Number(i.cantidad || 0),
        cantidadOriginal: Number(i.cantidadOriginal || 0),
        devuelto: Number(i.devuelto || 0),
        precio: Number(i.precio || 0),
        subtotal: Number(i.subtotal || 0),
        controlado: !!i.controlado,
      }));
      const { montoDevuelto } = neto;
      const cerrado = r.closedAt != null || String(r.status || "").toLowerCase() === "closed";
      return {
        id: r.id,
        numero: String(r.id).padStart(7, "0"),
        fecha: toISO(r.fecha),
        fechaAr: fmtAr(r.fecha),
        diaAr: diaAr(r.fecha),
        servicio: r.servicioId ? { id: r.servicioId, nombre: r.servicioNombre || "" } : null,
        solicitante: r.empleadoId ? getEmployeeDisplayName(r.empleadoId) : "",
        rol: r.rol || null,
        estado: cerrado ? "cerrado" : "abierto",
        nota: r.nota || null,
        // Fechas del recorrido, para poder ordenar/controlar por cuándo se terminó.
        cerradoEn: toISO(r.closedAt),
        cerradoEnAr: r.closedAt ? fmtAr(r.closedAt) : null,
        retiradoEn: toISO(r.retiroAt),
        retiradoEnAr: r.retiroAt ? fmtAr(r.retiroAt) : null,
        ultimoMovimientoAr: r.ultimoMovimiento ? fmtAr(r.ultimoMovimiento) : null,
        // Control interno del admin
        controlado: r.controladoAt != null,
        controladoEnAr: r.controladoAt ? fmtAr(r.controladoAt) : null,
        controladoPor: r.controladoPor ? (getEmployeeDisplayName(r.controladoPor) || null) : null,
        controlNota: r.controlNota || null,
        cantidadItems: items.reduce((a, i) => a + i.cantidad, 0),
        total: neto.totalNeto,
        totalOriginal: Number(r.total ?? 0),
        montoDevuelto,
        tuvoDevolucion: montoDevuelto > 0 || items.some((i) => i.devuelto > 0),
        items,
      };
    });

    res.json({ total, page, limit, desde: desde || null, hasta: hasta || null, pedidos });
  } catch (e) {
    console.error("[admin/pedidos]", e?.message);
    res.status(500).json({ error: "Error al listar pedidos" });
  }
});

/**
 * Marca o desmarca un pedido como CONTROLADO. Es sólo control interno del admin:
 * no cambia el estado del pedido, ni el stock, ni los informes.
 * Body: { controlado: boolean, nota?: string }
 */
router.put("/pedidos/:id/control", mustBeAdmin, (req, res) => {
  try {
    const id = Number(req.params.id);
    const empresaId = Number(req.user?.empresaId ?? 1);
    const owner = db.prepare(`SELECT empresa_id FROM Pedidos WHERE PedidoID = ?`).get(id);
    if (!owner) return res.status(404).json({ error: "Pedido no encontrado" });
    if (owner.empresa_id != null && Number(owner.empresa_id) !== empresaId) {
      return res.status(404).json({ error: "Pedido no encontrado" });
    }

    const marcar = req.body?.controlado !== false; // por defecto marca
    const nota = String(req.body?.nota ?? "").trim().slice(0, 500) || null;

    if (marcar) {
      db.prepare(
        `UPDATE Pedidos SET controlado_at = datetime('now'), controlado_por = ?, control_nota = ? WHERE PedidoID = ?`
      ).run(req.user?.id ?? null, nota, id);
    } else {
      db.prepare(
        `UPDATE Pedidos SET controlado_at = NULL, controlado_por = NULL, control_nota = NULL WHERE PedidoID = ?`
      ).run(id);
    }

    const r = db.prepare(`SELECT controlado_at, controlado_por, control_nota FROM Pedidos WHERE PedidoID = ?`).get(id);
    res.json({
      ok: true,
      id,
      controlado: r.controlado_at != null,
      controladoEnAr: r.controlado_at ? fmtAr(r.controlado_at) : null,
      controladoPor: r.controlado_por ? (getEmployeeDisplayName(r.controlado_por) || null) : null,
      controlNota: r.control_nota || null,
    });
  } catch (e) {
    console.error("[admin/pedidos/control]", e?.message);
    res.status(500).json({ error: "No se pudo actualizar el control" });
  }
});

/**
 * Marca o desmarca UN INSUMO del pedido como verificado (coincide con lo que
 * salió). Devuelve el avance del pedido para poder mostrar "3 de 5".
 * Body: { productoId, controlado }
 */
router.put("/pedidos/:id/control/item", mustBeAdmin, (req, res) => {
  try {
    const id = Number(req.params.id);
    const productoId = Number(req.body?.productoId);
    const empresaId = Number(req.user?.empresaId ?? 1);
    if (!Number.isFinite(productoId) || productoId <= 0) {
      return res.status(400).json({ error: "productoId inválido" });
    }

    const owner = db.prepare(`SELECT empresa_id FROM Pedidos WHERE PedidoID = ?`).get(id);
    if (!owner) return res.status(404).json({ error: "Pedido no encontrado" });
    if (owner.empresa_id != null && Number(owner.empresa_id) !== empresaId) {
      return res.status(404).json({ error: "Pedido no encontrado" });
    }

    const marcar = req.body?.controlado !== false;
    if (marcar) {
      db.prepare(
        `INSERT INTO pedido_item_control (pedido_id, producto_id, controlado_at, controlado_por)
         VALUES (?, ?, datetime('now'), ?)
         ON CONFLICT(pedido_id, producto_id) DO UPDATE SET controlado_at = datetime('now'), controlado_por = excluded.controlado_por`
      ).run(id, productoId, req.user?.id ?? null);
    } else {
      db.prepare(`DELETE FROM pedido_item_control WHERE pedido_id = ? AND producto_id = ?`).run(id, productoId);
    }

    const totalItems = db.prepare(`SELECT COUNT(*) AS n FROM v_pedido_items_neto WHERE PedidoID = ?`).get(id).n;
    const controlados = db.prepare(`
      SELECT COUNT(*) AS n FROM pedido_item_control c
      WHERE c.pedido_id = ?
        AND EXISTS (SELECT 1 FROM v_pedido_items_neto n WHERE n.PedidoID = c.pedido_id AND n.ProductoID = c.producto_id)
    `).get(id).n;

    res.json({ ok: true, id, productoId, controlado: marcar, controlados, totalItems, completo: totalItems > 0 && controlados >= totalItems });
  } catch (e) {
    console.error("[admin/pedidos/control/item]", e?.message);
    res.status(500).json({ error: "No se pudo marcar el insumo" });
  }
});

/** Servicios que tienen al menos un pedido: alimenta el filtro de la pantalla. */
router.get("/pedidos/servicios", mustBeAdmin, (req, res) => {
  try {
    const empresaId = Number(req.user?.empresaId ?? 1);
    const rows = db.prepare(`
      SELECT s.ServiciosID AS id, s.ServicioNombre AS nombre, COUNT(*) AS pedidos
      FROM Pedidos p JOIN Servicios s ON s.ServiciosID = p.ServicioID
      WHERE p.deleted_at IS NULL AND p.empresa_id = ?
        AND p.contabilizado_at IS NOT NULL
      GROUP BY s.ServiciosID, s.ServicioNombre
      ORDER BY s.ServicioNombre COLLATE NOCASE
    `).all(empresaId);
    res.json(rows);
  } catch {
    res.status(500).json({ error: "Error al listar servicios con pedidos" });
  }
});

router.delete("/orders/:id", mustBeAdmin, (req, res) => {
  try {
    const empresaId = req.user?.empresaId ?? 1;
    // Devuelve el stock si el pedido ya lo había descontado: antes se borraba
    // sin reponerlo y esas unidades quedaban faltando en el inventario.
    const r = softDeleteOrder(Number(req.params.id), empresaId);
    if (!r.ok) return res.status(r.error === "Pedido no encontrado" ? 404 : 400).json({ error: r.error });
    audit({ empresaId: req.user?.empresaId ?? null, usuario: req.user?.username || req.user?.email || null, accion: "delete", entidad: "Pedido", entidadId: req.params.id });
    res.json({ ok: true, stockDevuelto: r.stockDevuelto });
  } catch {
    res.status(500).json({ error: "Error al eliminar pedido" });
  }
});

router.put("/orders/:id/price", mustBeAdmin, (req, res) => {
  try {
    const id = Number(req.params.id);
    const empresaId = req.user?.empresaId ?? 1;
    const newPrice = Number(req.body?.newPrice ?? NaN);
    if (!Number.isFinite(newPrice)) return res.status(400).json({ error: "newPrice inválido" });
    const r = db.prepare(`UPDATE Pedidos SET Total = ? WHERE PedidoID = ? AND empresa_id = ?`).run(newPrice, id, empresaId);
    if (!r.changes) return res.status(404).json({ error: "Pedido no encontrado" });
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Error al actualizar total" });
  }
});

/* =========================
   Supervisores y servicios
   ========================= */

const EMP_ID = "EmpleadosID";
const EMP_NAME_EXPR = `
  TRIM(COALESCE(e.Nombre,'') || ' ' || COALESCE(e.Apellido,'')) ||
  CASE WHEN IFNULL(TRIM(e.username),'') <> '' THEN ' ('||e.username||')' ELSE '' END
`;
const SRV_ID = "ServiciosID";
const SRV_NAME = "ServicioNombre";

router.get("/services", mustBeAdmin, (req, res) => {
  try {
    ensureSupervisorPivotExclusive();
    const q         = String(req.query.q ?? "").trim();
    const empresaId = req.user?.empresaId ?? 1;
    const limit     = Math.min(Math.max(parseInt(req.query.limit ?? "25", 10) || 25, 1), 100);
    if (!q) return res.json([]);
    const like = `%${q}%`;

    const srvCols    = db.prepare("PRAGMA table_info(Servicios)").all().map(c => c.name.toLowerCase());
    const hasEmpresa = srvCols.includes("empresa_id");
    const eFilter    = hasEmpresa ? `AND s.empresa_id = ${Number(empresaId)}` : "";

    const rows = db.prepare(`
      SELECT s.${SRV_ID} AS id, s.${SRV_NAME} AS name,
        EXISTS (SELECT 1 FROM supervisor_services a WHERE CAST(a.ServicioID AS TEXT) = CAST(s.${SRV_ID} AS TEXT)) AS is_assigned,
        (SELECT a.EmpleadoID FROM supervisor_services a WHERE CAST(a.ServicioID AS TEXT) = CAST(s.${SRV_ID} AS TEXT) LIMIT 1) AS assigned_to_id,
        (SELECT ${EMP_NAME_EXPR} FROM supervisor_services a JOIN Empleados e ON e.${EMP_ID} = a.EmpleadoID WHERE CAST(a.ServicioID AS TEXT) = CAST(s.${SRV_ID} AS TEXT) LIMIT 1) AS assigned_to
      FROM Servicios s
      WHERE (s.${SRV_NAME} LIKE @like OR CAST(s.${SRV_ID} AS TEXT) LIKE @like) ${eFilter} AND s.deleted_at IS NULL
      ORDER BY s.${SRV_NAME} COLLATE NOCASE LIMIT ${limit}
    `).all({ like });

    res.json(rows.map((r) => ({ ...r, is_assigned: Number(r.is_assigned) === 1 ? 1 : 0 })));
  } catch (e) {
    console.error("GET /admin/services error:", e);
    res.status(500).json({ error: "Error al listar servicios" });
  }
});

router.get("/services-all", mustBeAdmin, (req, res) => {
  try {
    const empresaId  = req.user?.empresaId ?? 1;
    const srvCols    = db.prepare("PRAGMA table_info(Servicios)").all().map(c => c.name.toLowerCase());
    const hasEmpresa = srvCols.includes("empresa_id");
    const eFilter    = hasEmpresa ? `WHERE s.empresa_id = ${Number(empresaId)}` : "";

    const rows = db.prepare(`SELECT s.${SRV_ID} AS id, s.${SRV_NAME} AS name FROM Servicios s ${eFilter ? eFilter + " AND" : "WHERE"} s.deleted_at IS NULL ORDER BY s.${SRV_NAME} COLLATE NOCASE`).all();
    return res.json(Array.isArray(rows) ? rows : []);
  } catch (e) {
    console.error("GET /admin/services-all error:", e);
    return res.status(500).json({ error: "Error al listar servicios" });
  }
});

router.get("/services/export", mustBeAdmin, (req, res) => {
  try {
    const empresaId  = req.user?.empresaId ?? 1;
    const srvCols    = db.prepare("PRAGMA table_info(Servicios)").all().map(c => c.name.toLowerCase());
    const hasEmpresa = srvCols.includes("empresa_id");
    const eFilter    = hasEmpresa ? `WHERE empresa_id = ${Number(empresaId)}` : "";

const rows = db.prepare(`SELECT ${SRV_ID} AS id, ${SRV_NAME} AS name FROM Servicios ${eFilter ? eFilter + " AND" : "WHERE"} deleted_at IS NULL ORDER BY ${SRV_NAME} COLLATE NOCASE`).all();
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(rows.map((r) => ({ id: r.id, name: r.name ?? "" })));
    XLSX.utils.book_append_sheet(wb, ws, "Servicios");
    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });

    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="servicios.xlsx"`);
    return res.send(buf);
  } catch (e) {
    console.error("GET /admin/services/export error:", e);
    return res.status(500).json({ error: "No se pudo exportar el Excel de servicios" });
  }
});

router.post("/services/import", mustBeAdmin, upload.single("file"), (req, res) => {
  try {
    if (!req.file?.buffer) return res.status(400).json({ error: "Archivo requerido (field: file)" });
    const allowDelete = true;
    const empresaId = req.user?.empresaId ?? 1;

    const wb = XLSX.read(req.file.buffer, { type: "buffer" });
    const sheetName = wb.SheetNames?.[0];
    if (!sheetName) return res.status(400).json({ error: "El Excel está vacío" });
    const ws = wb.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(ws, { defval: "" });
    if (!Array.isArray(rows) || rows.length === 0) return res.status(400).json({ error: "El Excel está vacío" });

    const pick = (r, keys) => { for (const k of keys) if (r[k] !== undefined) return r[k]; return ""; };

    const T = "Servicios";
    const SRV_ID_COL = "ServiciosID";
    const SRV_NAME_COL = "ServicioNombre";

    const srvCols    = db.prepare("PRAGMA table_info(Servicios)").all().map(c => c.name.toLowerCase());
    const hasEmpresa = srvCols.includes("empresa_id");

    let updated = 0, inserted = 0, deleted = 0, skipped = 0;
    const errors = [];
    const excelIds = new Set();

    const tx = db.transaction(() => {
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const idStr = String(pick(r, ["id", "ID", "Id", SRV_ID_COL])).trim();
        const nameStr = String(pick(r, ["name", "NAME", "Nombre", "nombre", SRV_NAME_COL, "Servicio", "servicio"])).trim();

        if (!idStr) { skipped++; errors.push({ row: i + 2, error: "Falta id" }); continue; }
        excelIds.add(idStr);
        if (!nameStr) { skipped++; errors.push({ row: i + 2, error: "Falta name" }); continue; }

        const u = db.prepare(`UPDATE ${T} SET ${SRV_NAME_COL} = ? WHERE CAST(${SRV_ID_COL} AS TEXT) = CAST(? AS TEXT)`).run(nameStr, idStr);
        if (u.changes) { updated += u.changes; continue; }

        const ins = hasEmpresa
          ? db.prepare(`INSERT INTO ${T} (${SRV_ID_COL}, ${SRV_NAME_COL}, empresa_id) VALUES (?, ?, ?)`).run(idStr, nameStr, empresaId)
          : db.prepare(`INSERT INTO ${T} (${SRV_ID_COL}, ${SRV_NAME_COL}) VALUES (?, ?)`).run(idStr, nameStr);
        if (ins.changes) inserted += ins.changes; else skipped++;
      }

      if (allowDelete) {
        if (excelIds.size === 0) {
          errors.push({ row: 1, error: "El Excel debe tener columna id" });
        } else {
          // Solo servicios de la empresa del admin
          const eWhere = hasEmpresa ? `WHERE empresa_id = ${Number(empresaId)}` : "";
          const all = db.prepare(`SELECT ${SRV_ID_COL} AS id FROM ${T} ${eWhere}`).all();
          ensureSupervisorPivotExclusive();
          const { srv: SP_SRV_COL } = detectSPCols();

          const hasServiceBudgets = !!db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='service_budgets' LIMIT 1`).get();
          const hasServiceEmails = !!db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='service_emails' LIMIT 1`).get();

          const delAssign = db.prepare(`DELETE FROM supervisor_services WHERE CAST(ServicioID AS TEXT) = CAST(? AS TEXT)`);
          const delSP = db.prepare(`DELETE FROM service_products WHERE CAST(${SP_SRV_COL} AS TEXT) = CAST(? AS TEXT)`);
          const delWhere = hasEmpresa ? ` AND empresa_id = ${Number(empresaId)}` : "";
          const delSrv = db.prepare(`DELETE FROM ${T} WHERE CAST(${SRV_ID_COL} AS TEXT) = CAST(? AS TEXT)${delWhere}`);
          const delBud = hasServiceBudgets ? db.prepare(`DELETE FROM service_budgets WHERE CAST(service_id AS TEXT) = CAST(? AS TEXT)`) : null;
          const delEmails = hasServiceEmails ? db.prepare(`DELETE FROM service_emails WHERE CAST(service_id AS TEXT) = CAST(? AS TEXT)`) : null;

          for (const r of all) {
            const id = String(r.id);
            if (!excelIds.has(id)) {
              delAssign.run(id); delSP.run(id);
              if (delBud) delBud.run(id);
              if (delEmails) delEmails.run(id);
              const info = delSrv.run(id);
              deleted += info.changes || 0;
            }
          }
        }
      }
    });
    tx();

    return res.json({ ok: true, mode: "full", totalRows: rows.length, updated, inserted, deleted, skipped, errors: errors.slice(0, 50) });
  } catch (e) {
    console.error("POST /admin/services/import error:", e);
    return res.status(500).json({ error: e?.message || "No se pudo importar el Excel de servicios" });
  }
});

router.delete("/services/:id", mustBeAdmin, (req, res) => {
  try {
    const id = String(req.params.id || "").trim();
    if (!id) return res.status(400).json({ error: "id requerido" });

    const r = db.prepare(`UPDATE Servicios SET deleted_at = datetime('now') WHERE CAST(${SRV_ID} AS TEXT) = CAST(? AS TEXT) AND deleted_at IS NULL`).run(id);
    if (!r.changes) return res.status(404).json({ error: "Servicio no encontrado" });
    // Si no se saca de supervisor_services, el supervisor lo sigue viendo.
    const desasignados = desasignarServicio(id);
    audit({ empresaId: req.user?.empresaId ?? null, usuario: req.user?.username || req.user?.email || null, accion: "delete", entidad: "Servicio", entidadId: id, detalle: desasignados ? "Se quitó la asignación del supervisor" : null });
    return res.json({ ok: true, desasignado: desasignados > 0 });
  } catch (e) {
    console.error("DELETE /admin/services/:id error:", e);
    return res.status(500).json({ error: e?.message || "No se pudo eliminar el servicio" });
  }
});
router.put("/services/:id", mustBeAdmin, (req, res) => {
  try {
    const id = req.params.id;
    const name = String(req.body?.name ?? "").trim();
    if (!name) return res.status(400).json({ error: "El nombre es obligatorio" });

    const info = db.prepare(`PRAGMA table_info(Servicios)`).all();
    const idCol = info.find(c => c.pk === 1)?.name || "ServiciosID";
    const nameCol = info.some(c => c.name === "ServicioNombre")
      ? "ServicioNombre"
      : (info.find(c => /nombre|name/i.test(c.name))?.name || "ServicioNombre");

    const r = db.prepare(`UPDATE Servicios SET ${nameCol} = ? WHERE ${idCol} = ?`).run(name, id);
    if (r.changes === 0) return res.status(404).json({ error: "Servicio no encontrado" });

    try {
      audit({ empresaId: req.user?.empresaId ?? 1, usuario: req.user?.username || "admin", accion: "update", entidad: "Servicio", entidadId: String(id), detalle: `Nuevo nombre: ${name}` });
    } catch { /* noop */ }

    res.json({ ok: true, id, name });
  } catch (e) {
    console.error("PUT /admin/services/:id error:", e?.message || e);
    res.status(500).json({ error: "No se pudo actualizar el servicio" });
  }
});

router.post("/services-create", mustBeAdmin, (req, res) => {
  try {
    const name      = String(req.body?.name ?? "").trim();
    const empresaId = req.user?.empresaId ?? 1;
    if (!name) return res.status(400).json({ error: "El nombre es obligatorio" });

    const srvCols    = db.prepare("PRAGMA table_info(Servicios)").all().map(c => c.name.toLowerCase());
    const hasEmpresa = srvCols.includes("empresa_id");

    const exists = hasEmpresa
      ? db.prepare(`SELECT 1 FROM Servicios WHERE lower(trim(${SRV_NAME})) = lower(trim(?)) AND empresa_id = ? LIMIT 1`).get(name, empresaId)
      : db.prepare(`SELECT 1 FROM Servicios WHERE lower(trim(${SRV_NAME})) = lower(trim(?)) LIMIT 1`).get(name);
    if (exists) return res.status(409).json({ error: "Ya existe un servicio con ese nombre" });

    const info = hasEmpresa
      ? db.prepare(`INSERT INTO Servicios (${SRV_NAME}, empresa_id) VALUES (?, ?)`).run(name, empresaId)
      : db.prepare(`INSERT INTO Servicios (${SRV_NAME}) VALUES (?)`).run(name);

    return res.status(201).json({ ok: true, service: { id: Number(info.lastInsertRowid), name } });
  } catch (e) {
    console.error("POST /admin/services-create error:", e);
    return res.status(500).json({ error: "No se pudo crear el servicio" });
  }
});

router.get("/supervisors", mustBeAdmin, (req, res) => {
  try {
    const empresaId  = req.user?.empresaId ?? 1;
    const empCols    = db.prepare("PRAGMA table_info(Empleados)").all().map(c => c.name.toLowerCase());
    const hasEmpresa = empCols.includes("empresa_id");
    const eFilter    = hasEmpresa ? `AND e.empresa_id = ${Number(empresaId)}` : "";

    const rows = db.prepare(`
      SELECT e.${EMP_ID} AS id, ${EMP_NAME_EXPR} AS username
      FROM Empleados e
      WHERE EXISTS (SELECT 1 FROM Roles_Empleados re JOIN Roles r ON r.RolID = re.RolID WHERE re.EmpleadoID = e.${EMP_ID} AND lower(r.Nombre) = 'supervisor') ${eFilter}
      ORDER BY username COLLATE NOCASE
    `).all();
    res.json(rows);
  } catch {
    res.status(500).json({ error: "Error al listar supervisores" });
  }
});

router.get("/assignments", mustBeAdmin, (req, res) => {
  try {
    ensureSupervisorPivotExclusive();
    const EmpleadoID = req.query.EmpleadoID ? Number(req.query.EmpleadoID) : null;
    const empresaId  = req.user?.empresaId ?? 1;
    const srvCols    = db.prepare("PRAGMA table_info(Servicios)").all().map(c => c.name.toLowerCase());
    const hasEmpresa = srvCols.includes("empresa_id");
    const eFilter    = hasEmpresa ? `AND s.empresa_id = ${Number(empresaId)}` : "";
    // Los servicios eliminados no se listan aunque haya quedado la asignación.
    const bFilter    = srvCols.includes("deleted_at") ? "AND s.deleted_at IS NULL" : "";

    const base = `
      SELECT a.rowid AS id, a.EmpleadoID, a.ServicioID,
             (${EMP_NAME_EXPR}) AS supervisor_username, s.${SRV_NAME} AS service_name
      FROM supervisor_services a
      LEFT JOIN Empleados e ON e.${EMP_ID} = a.EmpleadoID
      LEFT JOIN Servicios s ON s.${SRV_ID} = a.ServicioID
      WHERE 1=1 ${eFilter} ${bFilter}
    `;
    const rows = EmpleadoID
      ? db.prepare(base + ` AND a.EmpleadoID = ? ORDER BY s.${SRV_NAME} COLLATE NOCASE`).all(EmpleadoID)
      : db.prepare(base + ` ORDER BY supervisor_username COLLATE NOCASE, s.${SRV_NAME} COLLATE NOCASE`).all();
    res.json(rows);
  } catch (e) {
    console.error("GET /admin/assignments error:", e);
    res.status(500).json({ error: "Error al listar asignaciones" });
  }
});

router.post("/assignments", mustBeAdmin, (req, res) => {
  try {
    const EmpleadoID = Number(req.body?.EmpleadoID);
    const ServicioID = Number(req.body?.ServicioID);
    if (!Number.isFinite(EmpleadoID) || !Number.isFinite(ServicioID)) return res.status(400).json({ error: "EmpleadoID y ServicioID son requeridos" });

    assignServiceToSupervisorExclusive(EmpleadoID, ServicioID);

    const assigned = db.prepare(`
      SELECT a.rowid AS id, a.EmpleadoID, a.ServicioID, (${EMP_NAME_EXPR}) AS supervisor_username, s.${SRV_NAME} AS service_name
      FROM supervisor_services a LEFT JOIN Empleados e ON e.${EMP_ID} = a.EmpleadoID LEFT JOIN Servicios s ON s.${SRV_ID} = a.ServicioID
      WHERE CAST(a.ServicioID AS TEXT) = CAST(? AS TEXT) LIMIT 1
    `).get(ServicioID);

    return res.status(201).json({ ok: true, assignment: assigned || { EmpleadoID, ServicioID } });
  } catch (e) {
    if (e?.status === 409 || e?.code === "SERVICE_TAKEN") return res.status(409).json({ error: e.message });
    if (/UNIQUE constraint failed: supervisor_services\.ServicioID/i.test(String(e?.message || ""))) return res.status(409).json({ error: "El servicio ya está asignado a otro supervisor" });
    console.error("POST /admin/assignments error:", e);
    res.status(500).json({ error: "Error al crear asignación" });
  }
});

router.post("/assignments/reassign", mustBeAdmin, (req, res) => {
  try {
    const EmpleadoID = Number(req.body?.EmpleadoID);
    const ServicioID = Number(req.body?.ServicioID);
    if (!Number.isFinite(EmpleadoID) || !Number.isFinite(ServicioID)) return res.status(400).json({ error: "EmpleadoID y ServicioID son requeridos" });
    reassignServiceToSupervisor(EmpleadoID, ServicioID);

    const assigned = db.prepare(`
      SELECT a.rowid AS id, a.EmpleadoID, a.ServicioID, (${EMP_NAME_EXPR}) AS supervisor_username, s.${SRV_NAME} AS service_name
      FROM supervisor_services a LEFT JOIN Empleados e ON e.${EMP_ID} = a.EmpleadoID LEFT JOIN Servicios s ON s.${SRV_ID} = a.ServicioID
      WHERE CAST(a.ServicioID AS TEXT) = CAST(? AS TEXT) LIMIT 1
    `).get(ServicioID);

    res.json({ ok: true, assignment: assigned || { EmpleadoID, ServicioID } });
  } catch (e) {
    console.error("POST /admin/assignments/reassign error:", e);
    res.status(500).json({ error: e?.message || "No se pudo reasignar" });
  }
});

router.delete("/assignments/:id", mustBeAdmin, (req, res) => {
  try {
    if (!unassignService({ id: Number(req.params.id) })) return res.status(404).json({ error: "Asignación no encontrada" });
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Error al eliminar asignación" });
  }
});

/* =========================
   Presupuestos por servicio
   ========================= */

router.get("/service-budgets", mustBeAdmin, (req, res) => {
  try {
    res.json(listServiceBudgets(req.user?.empresaId ?? 1));
  } catch (e) {
    console.error("[admin] GET /service-budgets error:", e?.message || e);
    res.status(500).json({ error: "Error al listar presupuestos" });
  }
});

router.put("/service-budgets/:id", mustBeAdmin, (req, res) => {
  const id = req.params.id;
  const presupuesto = Number(req.body?.presupuesto ?? req.body?.budget ?? NaN);
  const maxPct = Number(req.body?.maxPct ?? req.body?.porcentaje ?? req.body?.pct ?? NaN);
  if (!Number.isFinite(presupuesto) || presupuesto < 0) return res.status(400).json({ error: "Presupuesto inválido" });
  if (!Number.isFinite(maxPct) || maxPct <= 0) return res.status(400).json({ error: "Porcentaje máximo inválido" });
  try {
    const newVal = setBudgetForService(id, presupuesto, maxPct);
    return res.json({ servicioId: id, ...newVal });
  } catch (e) {
    console.error("[admin] PUT /service-budgets/:id", e);
    return res.status(500).json({ error: "Error interno" });
  }
});

/* =========================
   Emails por servicio
   ========================= */

router.get("/service-emails", mustBeAdmin, (req, res) => {
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS service_emails (service_id TEXT NOT NULL, email TEXT NOT NULL);`);
    const empresaId = req.user?.empresaId ?? 1;
    const rows = db.prepare(`
      SELECT se.service_id AS serviceId, se.email
      FROM service_emails se
      JOIN Servicios s ON CAST(s.ServiciosID AS TEXT) = CAST(se.service_id AS TEXT)
      WHERE s.empresa_id = ?
      ORDER BY CAST(se.service_id AS TEXT), se.email
    `).all(empresaId);
    const map = new Map();
    for (const r of rows) {
      const k = String(r.serviceId);
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(r.email);
    }
    const out = Array.from(map.entries()).map(([serviceId, emails]) => ({ serviceId, serviceName: getServiceNameById(serviceId) || serviceId, emails }));
    return res.json(out);
  } catch (e) {
    return res.status(500).json({ error: "Error al listar emails por servicio" });
  }
});

router.put("/service-emails/:serviceId", mustBeAdmin, (req, res) => {
  const serviceId = String(req.params.serviceId || "").trim();
  const raw = String(req.body.emails || "").trim();
  try {
    const empresaId = req.user?.empresaId ?? 1;
    const owner = db.prepare(`SELECT empresa_id FROM Servicios WHERE CAST(ServiciosID AS TEXT) = CAST(? AS TEXT)`).get(serviceId);
    if (!owner || Number(owner.empresa_id) !== Number(empresaId)) return res.status(404).json({ error: "Servicio no encontrado" });

    db.exec(`CREATE TABLE IF NOT EXISTS service_emails (service_id TEXT NOT NULL, email TEXT NOT NULL);`);
    const list = raw.split(/[,;]+/).map((s) => s.trim()).filter(Boolean);
    db.prepare(`DELETE FROM service_emails WHERE CAST(service_id AS TEXT) = CAST(? AS TEXT)`).run(serviceId);
    const ins = db.prepare(`INSERT INTO service_emails (service_id, email) VALUES (?, ?)`);
    for (const e of list) ins.run(serviceId, e);
    return res.json({ ok: true, serviceId, count: list.length });
  } catch (e) {
    return res.status(500).json({ error: "Error al actualizar emails de servicio" });
  }
});

/* ======================================================
   Servicio ⇄ Productos
   ====================================================== */

function detectSPCols() {
  ensureServiceProductsPivot();
  const cols = db.prepare(`PRAGMA table_info('service_products')`).all().map((c) => String(c.name).toLowerCase());
  if (cols.includes("servicioid") && cols.includes("productoid")) return { srv: "ServicioID", prod: "ProductoID" };
  if (cols.includes("servicio_id") && cols.includes("producto_id")) return { srv: "servicio_id", prod: "producto_id" };
  if (cols.includes("service_id") && cols.includes("product_id")) return { srv: "service_id", prod: "product_id" };
  return { srv: "ServicioID", prod: "ProductoID" };
}

router.get("/sp/assignments/:serviceId", mustBeAdmin, (req, res) => {
  try {
    const { srv, prod } = detectSPCols();
    const sid = String(req.params.serviceId || "").trim();
    if (!sid) return res.status(400).json({ error: "serviceId requerido" });
    const rows = db.prepare(`SELECT ${prod} AS pid FROM service_products WHERE CAST(${srv} AS TEXT) = CAST(? AS TEXT)`).all(sid);
    res.json({ ok: true, serviceId: sid, productIds: rows.map((r) => String(r.pid)) });
  } catch (e) {
    console.error("GET /admin/sp/assignments error:", e?.message || e);
    res.status(500).json({ error: "No se pudo leer asignaciones" });
  }
});

router.put("/sp/assignments/:serviceId", mustBeAdmin, (req, res) => {
  try {
    const { srv, prod } = detectSPCols();
    const sid = String(req.params.serviceId || "").trim();
    const desired = new Set(Array.isArray(req.body?.productIds) ? req.body.productIds.map((x) => String(x)) : []);
    if (!sid) return res.status(400).json({ error: "serviceId requerido" });

    const existing = new Set(db.prepare(`SELECT ${prod} AS pid FROM service_products WHERE CAST(${srv} AS TEXT) = CAST(? AS TEXT)`).all(sid).map((r) => String(r.pid)));
    const toAdd = [...desired].filter((id) => !existing.has(id));
    const toDel = [...existing].filter((id) => !desired.has(id));

    const ins = db.prepare(`INSERT INTO service_products (${srv}, ${prod}) VALUES (?, ?)`);
    const del = db.prepare(`DELETE FROM service_products WHERE CAST(${srv} AS TEXT) = CAST(? AS TEXT) AND CAST(${prod} AS TEXT) = CAST(? AS TEXT)`);

    const tx = db.transaction(() => {
      let added = 0, removed = 0;
      const insVis = db.prepare(`INSERT OR IGNORE INTO ProductRoleVisibility (product_id, role) VALUES (?, 'supervisor')`);
      for (const pid of toAdd) { added += ins.run(sid, pid).changes; insVis.run(pid); }
      for (const pid of toDel) removed += del.run(sid, pid).changes;
      return { added, removed };
    });

    const { added, removed } = tx();
    res.json({ ok: true, serviceId: sid, added, removed, productIds: [...desired] });
  } catch (e) {
    console.error("PUT /admin/sp/assignments error:", e?.message || e);
    res.status(500).json({ error: "No se pudieron actualizar las asignaciones" });
  }
});

/* ------------------------------------------------------
   La vista inversa: un insumo y a qué servicios va.
   Dar de alta un insumo que va a media empresa servicio
   por servicio era imposible; acá se hace de una.
   ------------------------------------------------------ */

// Servicios vivos de la empresa del admin, con el nombre del producto.
function serviciosDeLaEmpresa(empresaId) {
  const srvCols = db.prepare("PRAGMA table_info(Servicios)").all().map((c) => c.name.toLowerCase());
  const eWhere  = srvCols.includes("empresa_id") ? `AND s.empresa_id = ${Number(empresaId)}` : "";
  const bWhere  = srvCols.includes("deleted_at") ? "AND s.deleted_at IS NULL" : "";
  return db.prepare(`
    SELECT s.${SRV_ID} AS id, s.${SRV_NAME} AS name
    FROM Servicios s WHERE 1=1 ${eWhere} ${bWhere}
    ORDER BY s.${SRV_NAME} COLLATE NOCASE
  `).all();
}

function productoDeLaEmpresa(productId, empresaId) {
  const row = db.prepare(`SELECT ProductID AS id, ProductName AS name, Code AS code FROM Productos WHERE CAST(ProductID AS TEXT) = CAST(? AS TEXT) AND empresa_id = ?`)
    .get(String(productId), Number(empresaId));
  return row || null;
}

router.get("/sp/by-product/:productId", mustBeAdmin, (req, res) => {
  try {
    const { srv, prod } = detectSPCols();
    const empresaId = req.user?.empresaId ?? 1;
    const producto  = productoDeLaEmpresa(req.params.productId, empresaId);
    if (!producto) return res.status(404).json({ error: "Producto no encontrado" });

    const servicios = serviciosDeLaEmpresa(empresaId);
    const validos   = new Set(servicios.map((s) => String(s.id)));
    const asignados = db.prepare(`SELECT ${srv} AS sid FROM service_products WHERE CAST(${prod} AS TEXT) = CAST(? AS TEXT)`)
      .all(String(producto.id))
      .map((r) => String(r.sid))
      .filter((sid) => validos.has(sid));   // no se muestran los de otra empresa ni los borrados

    res.json({ ok: true, producto, servicios, serviceIds: asignados });
  } catch (e) {
    console.error("GET /admin/sp/by-product error:", e?.message || e);
    res.status(500).json({ error: "No se pudo leer a qué servicios va el insumo" });
  }
});

router.put("/sp/by-product/:productId", mustBeAdmin, (req, res) => {
  try {
    const { srv, prod } = detectSPCols();
    const empresaId = req.user?.empresaId ?? 1;
    const producto  = productoDeLaEmpresa(req.params.productId, empresaId);
    if (!producto) return res.status(404).json({ error: "Producto no encontrado" });

    const validos = new Set(serviciosDeLaEmpresa(empresaId).map((s) => String(s.id)));
    const pedidos = Array.isArray(req.body?.serviceIds) ? req.body.serviceIds.map(String) : [];
    const ignorados = pedidos.filter((sid) => !validos.has(sid));
    const deseados  = new Set(pedidos.filter((sid) => validos.has(sid)));

    // Sólo se tocan los servicios de esta empresa: los de la otra quedan como están.
    const actuales = new Set(
      db.prepare(`SELECT ${srv} AS sid FROM service_products WHERE CAST(${prod} AS TEXT) = CAST(? AS TEXT)`)
        .all(String(producto.id)).map((r) => String(r.sid)).filter((sid) => validos.has(sid))
    );

    const ins = db.prepare(`INSERT OR IGNORE INTO service_products (${srv}, ${prod}) VALUES (?, ?)`);
    const del = db.prepare(`DELETE FROM service_products WHERE CAST(${srv} AS TEXT) = CAST(? AS TEXT) AND CAST(${prod} AS TEXT) = CAST(? AS TEXT)`);
    const insVis = db.prepare(`INSERT OR IGNORE INTO ProductRoleVisibility (product_id, role) VALUES (?, 'supervisor')`);

    const tx = db.transaction(() => {
      let added = 0, removed = 0;
      for (const sid of deseados) if (!actuales.has(sid)) added += ins.run(sid, String(producto.id)).changes;
      for (const sid of actuales) if (!deseados.has(sid)) removed += del.run(sid, String(producto.id)).changes;
      if (added) insVis.run(String(producto.id));
      return { added, removed };
    });

    const { added, removed } = tx();
    res.json({ ok: true, productId: String(producto.id), added, removed, ignorados: ignorados.length });
  } catch (e) {
    console.error("PUT /admin/sp/by-product error:", e?.message || e);
    res.status(500).json({ error: "No se pudieron actualizar los servicios del insumo" });
  }
});

/* Cargar todos los insumos en todos los servicios de una sola vez.

   En Pazar todos los servicios piden del mismo catálogo, así que asignar
   insumo por insumo no aporta nada. En Kazaro NO se ofrece: ahí la lista de
   cada servicio sale de los rubros y el próximo recálculo pisaría esta carga
   (ver recalcularInsumosDeServicio en db.js). */
function alcanceAsignarTodo(empresaId) {
  const { srv, prod } = detectSPCols();
  const servicios = serviciosDeLaEmpresa(empresaId);
  const insumos = db.prepare(
    `SELECT ProductID AS id FROM Productos WHERE empresa_id = ? AND COALESCE(is_active, 1) = 1`
  ).all(empresaId);

  // Por join y no por listas de ids: una lista larga rompe el tope de
  // parámetros de SQLite cuando la empresa crece.
  const yaAsignados = db.prepare(`
    SELECT COUNT(*) AS n
    FROM service_products sp
    JOIN Servicios s ON CAST(s.${SRV_ID} AS INTEGER) = CAST(sp.${srv} AS INTEGER)
     AND s.empresa_id = @empresa AND s.deleted_at IS NULL
    JOIN Productos p ON CAST(p.ProductID AS TEXT) = CAST(sp.${prod} AS TEXT)
     AND p.empresa_id = @empresa AND COALESCE(p.is_active, 1) = 1
  `).get({ empresa: Number(empresaId) }).n;

  const total = servicios.length * insumos.length;
  return { srv, prod, servicios, insumos, total, yaAsignados, faltan: total - yaAsignados };
}

router.get("/sp/asignar-todo", mustBeAdmin, (req, res) => {
  try {
    const empresaId = Number(req.user?.empresaId ?? 1);
    if (empresaId === EMPRESA_CON_GRUPOS) {
      return res.json({ ok: true, disponible: false, motivo: "En Kazaro los insumos de cada servicio salen de los rubros." });
    }
    const a = alcanceAsignarTodo(empresaId);
    res.json({ ok: true, disponible: true, servicios: a.servicios.length, insumos: a.insumos.length, faltan: a.faltan, yaAsignados: a.yaAsignados });
  } catch (e) {
    console.error("GET /admin/sp/asignar-todo error:", e?.message || e);
    res.status(500).json({ error: "No se pudo calcular el alcance" });
  }
});

router.post("/sp/asignar-todo", mustBeAdmin, (req, res) => {
  try {
    const empresaId = Number(req.user?.empresaId ?? 1);
    if (empresaId === EMPRESA_CON_GRUPOS) {
      return res.status(409).json({ error: "En Kazaro la lista de cada servicio sale de los rubros: usá la regla, no esta carga." });
    }
    const { srv, prod, servicios, insumos, faltan } = alcanceAsignarTodo(empresaId);
    if (!servicios.length) return res.status(400).json({ error: "No hay servicios cargados" });
    if (!insumos.length) return res.status(400).json({ error: "No hay insumos activos" });

    const ins = db.prepare(`INSERT OR IGNORE INTO service_products (${srv}, ${prod}) VALUES (?, ?)`);
    const vis = db.prepare(`INSERT OR IGNORE INTO ProductRoleVisibility (product_id, role) VALUES (?, 'supervisor')`);
    const agregados = db.transaction(() => {
      let n = 0;
      for (const p of insumos) {
        vis.run(String(p.id));
        for (const s of servicios) n += ins.run(String(Math.trunc(Number(s.id))), String(p.id)).changes;
      }
      return n;
    })();

    audit({
      empresaId, usuario: req.user?.username || req.user?.email || null,
      accion: "update", entidad: "service_products", entidadId: "todos",
      detalle: `Todos los insumos a todos los servicios: ${insumos.length} insumos × ${servicios.length} servicios, ${agregados} nuevos`,
    });

    res.json({ ok: true, servicios: servicios.length, insumos: insumos.length, agregados, faltabanAntes: faltan });
  } catch (e) {
    console.error("POST /admin/sp/asignar-todo error:", e?.message || e);
    res.status(500).json({ error: "No se pudieron asignar los insumos" });
  }
});

/* ------------------------------------------------------
   Clasificación de servicios: grupo (rubro) y zona.
   Se cargan desde la planilla que el área ya mantenía y
   después se editan a mano en la app.
   ------------------------------------------------------ */

const sinAcentos = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "");
const claveNombre = (s) => sinAcentos(s).toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim();
// "MUNICIPALIDAD- SALUD" y "PUBLICOS y PULIZIA" quedan legibles y parejos.
const limpiarGrupo = (s) => String(s ?? "").replace(/\s*-\s*/g, " - ").replace(/\s+/g, " ").trim().toUpperCase();
const limpiarZona = (s) => sinAcentos(s).replace(/\s+/g, " ").trim().toUpperCase();

const TIPOS_CLASIF = { grupo: "grupo", zona: "zona" };
const limpiarPorTipo = (tipo, v) => (tipo === "grupo" ? limpiarGrupo(v) : limpiarZona(v));

function catalogoDe(tipo, empresaId) {
  const campo = tipo === "grupo" ? "grupo" : "zona";
  return db.prepare(`
    SELECT c.nombre,
           (SELECT COUNT(*) FROM Servicios s
             WHERE s.empresa_id = c.empresa_id AND s.deleted_at IS NULL AND s.${campo} = c.nombre) AS usados
    FROM clasificacion_catalogo c
    WHERE c.tipo = ? AND c.empresa_id = ?
    ORDER BY c.nombre COLLATE NOCASE
  `).all(tipo, Number(empresaId));
}

router.get("/services/clasificacion", mustBeAdmin, (req, res) => {
  try {
    const empresaId = req.user?.empresaId ?? 1;
    const servicios = db.prepare(`
      SELECT ${SRV_ID} AS id, ${SRV_NAME} AS name, grupo, zona
      FROM Servicios WHERE empresa_id = ? AND deleted_at IS NULL
      ORDER BY ${SRV_NAME} COLLATE NOCASE
    `).all(Number(empresaId));

    res.json({
      ok: true,
      servicios,
      grupos: catalogoDe("grupo", empresaId),
      zonas: catalogoDe("zona", empresaId),
    });
  } catch (e) {
    console.error("GET /admin/services/clasificacion error:", e?.message || e);
    res.status(500).json({ error: "No se pudo leer la clasificación" });
  }
});

router.post("/clasificacion/:tipo", mustBeAdmin, (req, res) => {
  try {
    const tipo = TIPOS_CLASIF[String(req.params.tipo || "").toLowerCase()];
    if (!tipo) return res.status(400).json({ error: "Tipo desconocido" });
    const empresaId = req.user?.empresaId ?? 1;

    const nombre = limpiarPorTipo(tipo, req.body?.nombre);
    if (!nombre) return res.status(400).json({ error: `El nombre ${tipo === "grupo" ? "del grupo" : "de la zona"} no puede estar vacío` });

    const ya = db.prepare(`SELECT 1 FROM clasificacion_catalogo WHERE tipo = ? AND nombre = ? AND empresa_id = ?`).get(tipo, nombre, Number(empresaId));
    if (ya) return res.status(409).json({ error: `“${nombre}” ya existe` });

    db.prepare(`INSERT INTO clasificacion_catalogo (tipo, nombre, empresa_id) VALUES (?, ?, ?)`).run(tipo, nombre, Number(empresaId));
    res.status(201).json({ ok: true, nombre, [tipo === "grupo" ? "grupos" : "zonas"]: catalogoDe(tipo, empresaId) });
  } catch (e) {
    console.error("POST /admin/clasificacion error:", e?.message || e);
    res.status(500).json({ error: "No se pudo crear" });
  }
});

router.put("/clasificacion/:tipo/:nombre", mustBeAdmin, (req, res) => {
  try {
    const tipo = TIPOS_CLASIF[String(req.params.tipo || "").toLowerCase()];
    if (!tipo) return res.status(400).json({ error: "Tipo desconocido" });
    const empresaId = req.user?.empresaId ?? 1;
    const campo = tipo === "grupo" ? "grupo" : "zona";

    const viejo = limpiarPorTipo(tipo, decodeURIComponent(req.params.nombre));
    const nuevo = limpiarPorTipo(tipo, req.body?.nombre);
    if (!nuevo) return res.status(400).json({ error: "El nombre nuevo no puede estar vacío" });

    const existe = db.prepare(`SELECT 1 FROM clasificacion_catalogo WHERE tipo = ? AND nombre = ? AND empresa_id = ?`).get(tipo, viejo, Number(empresaId));
    if (!existe) return res.status(404).json({ error: "No existe" });
    if (nuevo !== viejo && db.prepare(`SELECT 1 FROM clasificacion_catalogo WHERE tipo = ? AND nombre = ? AND empresa_id = ?`).get(tipo, nuevo, Number(empresaId))) {
      return res.status(409).json({ error: `“${nuevo}” ya existe` });
    }

    // Renombrar arrastra a los servicios que lo estaban usando.
    const tx = db.transaction(() => {
      db.prepare(`UPDATE clasificacion_catalogo SET nombre = ? WHERE tipo = ? AND nombre = ? AND empresa_id = ?`).run(nuevo, tipo, viejo, Number(empresaId));
      return db.prepare(`UPDATE Servicios SET ${campo} = ? WHERE ${campo} = ? AND empresa_id = ?`).run(nuevo, viejo, Number(empresaId)).changes;
    });
    const servicios = tx();

    res.json({ ok: true, nombre: nuevo, servicios, [tipo === "grupo" ? "grupos" : "zonas"]: catalogoDe(tipo, empresaId) });
  } catch (e) {
    console.error("PUT /admin/clasificacion error:", e?.message || e);
    res.status(500).json({ error: "No se pudo renombrar" });
  }
});

router.delete("/clasificacion/:tipo/:nombre", mustBeAdmin, (req, res) => {
  try {
    const tipo = TIPOS_CLASIF[String(req.params.tipo || "").toLowerCase()];
    if (!tipo) return res.status(400).json({ error: "Tipo desconocido" });
    const empresaId = req.user?.empresaId ?? 1;
    const campo = tipo === "grupo" ? "grupo" : "zona";
    const nombre = limpiarPorTipo(tipo, decodeURIComponent(req.params.nombre));

    // Los servicios que lo usaban quedan sin clasificar, no se borran.
    const tx = db.transaction(() => {
      const libres = db.prepare(`UPDATE Servicios SET ${campo} = NULL WHERE ${campo} = ? AND empresa_id = ?`).run(nombre, Number(empresaId)).changes;
      const borrados = db.prepare(`DELETE FROM clasificacion_catalogo WHERE tipo = ? AND nombre = ? AND empresa_id = ?`).run(tipo, nombre, Number(empresaId)).changes;
      return { libres, borrados };
    });
    const { libres, borrados } = tx();
    if (!borrados) return res.status(404).json({ error: "No existe" });

    res.json({ ok: true, servicios: libres, [tipo === "grupo" ? "grupos" : "zonas"]: catalogoDe(tipo, empresaId) });
  } catch (e) {
    console.error("DELETE /admin/clasificacion error:", e?.message || e);
    res.status(500).json({ error: "No se pudo borrar" });
  }
});

router.put("/services/:id/clasificacion", mustBeAdmin, (req, res) => {
  try {
    const empresaId = req.user?.empresaId ?? 1;
    // Mandar el campo vacío lo borra; no mandarlo lo deja como está.
    const tieneGrupo = Object.prototype.hasOwnProperty.call(req.body || {}, "grupo");
    const tieneZona = Object.prototype.hasOwnProperty.call(req.body || {}, "zona");
    if (!tieneGrupo && !tieneZona) return res.status(400).json({ error: "Nada para actualizar" });

    const sets = [], params = [];
    for (const [tipo, presente] of [["grupo", tieneGrupo], ["zona", tieneZona]]) {
      if (!presente) continue;
      const valor = limpiarPorTipo(tipo, req.body[tipo]) || null;
      // Sólo se aceptan valores del catálogo: vacío limpia, cualquier otra cosa
      // sería un grupo fantasma que no aparece en la lista para elegir.
      if (valor && !db.prepare(`SELECT 1 FROM clasificacion_catalogo WHERE tipo = ? AND nombre = ? AND empresa_id = ?`).get(tipo, valor, Number(empresaId))) {
        return res.status(400).json({ error: `“${valor}” no está en la lista de ${tipo === "grupo" ? "grupos" : "zonas"}. Creala primero.` });
      }
      sets.push(`${tipo} = ?`);
      params.push(valor);
    }
    params.push(String(req.params.id), Number(empresaId));

    const r = db.prepare(`UPDATE Servicios SET ${sets.join(", ")} WHERE CAST(${SRV_ID} AS TEXT) = CAST(? AS TEXT) AND empresa_id = ? AND deleted_at IS NULL`).run(...params);
    if (!r.changes) return res.status(404).json({ error: "Servicio no encontrado" });
    res.json({ ok: true });
  } catch (e) {
    console.error("PUT /admin/services/:id/clasificacion error:", e?.message || e);
    res.status(500).json({ error: "No se pudo guardar la clasificación" });
  }
});

router.post("/services/clasificacion/aplicar", mustBeAdmin, (req, res) => {
  try {
    const empresaId = req.user?.empresaId ?? 1;
    const cambios = Array.isArray(req.body?.cambios) ? req.body.cambios : [];
    if (!cambios.length) return res.status(400).json({ error: "No hay cambios para aplicar" });

    const validos = new Set(
      db.prepare(`SELECT ${SRV_ID} AS id FROM Servicios WHERE empresa_id = ? AND deleted_at IS NULL`).all(Number(empresaId)).map((r) => String(r.id))
    );
    const donde = `WHERE CAST(${SRV_ID} AS TEXT) = CAST(? AS TEXT) AND empresa_id = ?`;
    const updAmbos = db.prepare(`UPDATE Servicios SET grupo = ?, zona = ? ${donde}`);
    const updGrupo = db.prepare(`UPDATE Servicios SET grupo = ? ${donde}`);
    const updZona = db.prepare(`UPDATE Servicios SET zona = ? ${donde}`);

    // Lo que traiga el archivo (o la asignación en tanda) entra al catálogo:
    // si no, quedaría puesto en el servicio pero no en la lista para elegir.
    const alCatalogo = db.prepare(`INSERT OR IGNORE INTO clasificacion_catalogo (tipo, nombre, empresa_id) VALUES (?, ?, ?)`);

    let aplicados = 0, ignorados = 0;
    const tx = db.transaction(() => {
      for (const c of cambios) {
        const id = String(c?.servicioId ?? "");
        if (!validos.has(id)) { ignorados++; continue; }
        const g0 = limpiarGrupo(c.grupo), z0 = limpiarZona(c.zona);
        if (g0) alCatalogo.run("grupo", g0, Number(empresaId));
        if (z0) alCatalogo.run("zona", z0, Number(empresaId));
        // El campo que no viene se deja como está: así se puede cambiar sólo
        // el grupo de muchos servicios sin borrarles la zona.
        const tieneG = Object.prototype.hasOwnProperty.call(c, "grupo");
        const tieneZ = Object.prototype.hasOwnProperty.call(c, "zona");
        if (!tieneG && !tieneZ) { ignorados++; continue; }
        const g = g0 || null;
        const z = z0 || null;
        if (tieneG && tieneZ) aplicados += updAmbos.run(g, z, id, Number(empresaId)).changes;
        else if (tieneG) aplicados += updGrupo.run(g, id, Number(empresaId)).changes;
        else aplicados += updZona.run(z, id, Number(empresaId)).changes;
      }
    });
    tx();

    audit({ empresaId, usuario: req.user?.username || null, accion: "update", entidad: "Servicio", entidadId: "varios", detalle: `Clasificación: ${aplicados} servicios` });
    res.json({ ok: true, aplicados, ignorados });
  } catch (e) {
    console.error("POST /admin/services/clasificacion/aplicar error:", e?.message || e);
    res.status(500).json({ error: "No se pudo aplicar la clasificación" });
  }
});

/* ------------------------------------------------------
   Rubros de insumos: en vez de cargar insumo por insumo,
   cada insumo va en un rubro y cada servicio de Kazaro
   dice qué rubros lleva; sus insumos se arman solos.
   ------------------------------------------------------ */

function soloKazaro(req, res) {
  if (Number(req.user?.empresaId ?? 1) !== EMPRESA_CON_GRUPOS) {
    res.status(403).json({ error: "Los rubros de insumos son sólo de Kazaro" });
    return false;
  }
  return true;
}

// Los rubros con sus insumos. Los que no tienen rubro traen una sugerencia,
// que no cuenta para nada hasta que se confirma.
router.get("/rubros", mustBeAdmin, (req, res) => {
  try {
    if (!soloKazaro(req, res)) return;
    const rubros = listarRubros();
    const idPorNombre = new Map(rubros.map((r) => [r.nombre.toLowerCase(), r.id]));
    const existentes = new Set(rubros.map((r) => r.id));
    const asignados = leerRubrosDeProductos();

    const productos = db.prepare(`
      SELECT p.ProductID AS id, p.ProductName AS name, p.Code AS code,
             p.CategoriaID AS categoryId, c.CategoriaNombre AS categoryName,
             COALESCE(p.is_active, 1) AS activo
      FROM Productos p
      LEFT JOIN Categorias c ON c.CategoriaID = p.CategoriaID
      WHERE p.empresa_id = ?
      ORDER BY p.ProductName COLLATE NOCASE
    `).all(EMPRESA_CON_GRUPOS).map((p) => {
      const actual = asignados.get(String(p.id));
      const rubroId = existentes.has(actual) ? actual : null;
      const sugerido = rubroId == null ? sugerirRubro(p.name, p.categoryName) : null;
      return {
        ...p,
        rubroId,
        sugeridoId: sugerido ? idPorNombre.get(sugerido.toLowerCase()) ?? null : null,
      };
    });

    res.json({ ok: true, rubros, productos });
  } catch (e) {
    console.error("GET /admin/rubros error:", e?.message || e);
    res.status(500).json({ error: "No se pudieron leer los rubros" });
  }
});

const limpiarNombreRubro = (v) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
const limpiarCriterio = (v) => String(v ?? "").trim().slice(0, 400);

router.post("/rubros", mustBeAdmin, (req, res) => {
  try {
    if (!soloKazaro(req, res)) return;
    const nombre = limpiarNombreRubro(req.body?.nombre);
    if (!nombre) return res.status(400).json({ error: "Poné un nombre para el rubro" });
    const orden = db.prepare(`SELECT COALESCE(MAX(orden), 0) + 1 AS o FROM insumo_rubros WHERE empresa_id = ?`).get(EMPRESA_CON_GRUPOS).o;
    const info = db.prepare(`INSERT INTO insumo_rubros (empresa_id, nombre, criterio, por_servicio, orden) VALUES (?, ?, ?, ?, ?)`)
      .run(EMPRESA_CON_GRUPOS, nombre, limpiarCriterio(req.body?.criterio), req.body?.porServicio === false ? 0 : 1, orden);
    audit({ empresaId: EMPRESA_CON_GRUPOS, usuario: req.user?.username || null, accion: "create", entidad: "Rubro", entidadId: String(info.lastInsertRowid), detalle: nombre });
    res.status(201).json({ ok: true, id: Number(info.lastInsertRowid) });
  } catch (e) {
    if (/UNIQUE/i.test(e?.message || "")) return res.status(409).json({ error: "Ya existe un rubro con ese nombre" });
    console.error("POST /admin/rubros error:", e?.message || e);
    res.status(500).json({ error: "No se pudo crear el rubro" });
  }
});

router.put("/rubros/:id", mustBeAdmin, (req, res) => {
  try {
    if (!soloKazaro(req, res)) return;
    const rubro = rubroDeLaEmpresa(req.params.id);
    if (!rubro) return res.status(404).json({ error: "Rubro no encontrado" });

    const nombre = req.body?.nombre !== undefined ? limpiarNombreRubro(req.body.nombre) : rubro.nombre;
    if (!nombre) return res.status(400).json({ error: "El rubro necesita un nombre" });
    const criterio = req.body?.criterio !== undefined ? limpiarCriterio(req.body.criterio) : rubro.criterio;
    const porServicio = req.body?.porServicio !== undefined ? (req.body.porServicio ? 1 : 0) : rubro.por_servicio;

    db.prepare(`UPDATE insumo_rubros SET nombre = ?, criterio = ?, por_servicio = ? WHERE id = ?`)
      .run(nombre, criterio, porServicio, rubro.id);
    // Si cambia si entra o no en la regla, cambia lo que ve cada servicio.
    const recalculo = porServicio !== rubro.por_servicio ? recalcularTodosLosServicios() : null;
    audit({ empresaId: EMPRESA_CON_GRUPOS, usuario: req.user?.username || null, accion: "update", entidad: "Rubro", entidadId: String(rubro.id), detalle: `${rubro.nombre} → ${nombre}${porServicio ? "" : " (fuera de la regla)"}` });
    res.json({ ok: true, recalculo });
  } catch (e) {
    if (/UNIQUE/i.test(e?.message || "")) return res.status(409).json({ error: "Ya existe un rubro con ese nombre" });
    console.error("PUT /admin/rubros error:", e?.message || e);
    res.status(500).json({ error: "No se pudo guardar el rubro" });
  }
});

// Borrar un rubro deja sus insumos "sin clasificar". Lo que ya tenían los
// servicios no se quita: sin rubro, la regla deja de manejar ese insumo.
router.delete("/rubros/:id", mustBeAdmin, (req, res) => {
  try {
    if (!soloKazaro(req, res)) return;
    const rubro = rubroDeLaEmpresa(req.params.id);
    if (!rubro) return res.status(404).json({ error: "Rubro no encontrado" });
    const liberados = db.transaction(() => {
      const n = db.prepare(`DELETE FROM producto_rubro WHERE rubro_id = ?`).run(rubro.id).changes;
      db.prepare(`DELETE FROM servicio_rubros WHERE rubro_id = ?`).run(rubro.id);
      db.prepare(`DELETE FROM insumo_rubros WHERE id = ?`).run(rubro.id);
      return n;
    })();
    const recalculo = recalcularTodosLosServicios();
    audit({ empresaId: EMPRESA_CON_GRUPOS, usuario: req.user?.username || null, accion: "delete", entidad: "Rubro", entidadId: String(rubro.id), detalle: `${rubro.nombre}: ${liberados} insumos quedaron sin clasificar` });
    res.json({ ok: true, liberados, recalculo });
  } catch (e) {
    console.error("DELETE /admin/rubros error:", e?.message || e);
    res.status(500).json({ error: "No se pudo borrar el rubro" });
  }
});

// Cambia el rubro de uno o varios insumos. rubroId null = sin clasificar.
router.put("/rubros-productos", mustBeAdmin, (req, res) => {
  try {
    if (!soloKazaro(req, res)) return;
    const pedidas = Array.isArray(req.body?.asignaciones) ? req.body.asignaciones : [];
    if (!pedidas.length) return res.status(400).json({ error: "No hay cambios para guardar" });

    // Sólo insumos y rubros de la empresa: lo de otra empresa se descarta.
    const validos = new Set(
      db.prepare(`SELECT ProductID AS id FROM Productos WHERE empresa_id = ?`).all(EMPRESA_CON_GRUPOS).map((r) => String(r.id))
    );
    const rubros = new Set(listarRubros().map((r) => r.id));
    const limpias = [];
    for (const a of pedidas) {
      const productId = String(a?.productId ?? "");
      const rubroId = a?.rubroId == null || a.rubroId === "" ? null : Number(a.rubroId);
      if (!validos.has(productId)) continue;
      if (rubroId != null && !rubros.has(rubroId)) continue;
      limpias.push({ productId, rubroId });
    }

    asignarRubroAProductos(limpias);
    const recalculo = recalcularTodosLosServicios();
    res.json({ ok: true, guardados: limpias.length, ignorados: pedidas.length - limpias.length, recalculo });
  } catch (e) {
    console.error("PUT /admin/rubros-productos error:", e?.message || e);
    res.status(500).json({ error: "No se pudieron guardar los rubros" });
  }
});

// Qué rubros lleva un servicio.
router.get("/servicio-rubros/:serviceId", mustBeAdmin, (req, res) => {
  try {
    if (!soloKazaro(req, res)) return;
    const row = db.prepare(`
      SELECT ServiciosID AS id, ${SRV_NAME} AS name, rubros_definidos
      FROM Servicios WHERE CAST(ServiciosID AS INTEGER) = CAST(? AS INTEGER) AND empresa_id = ? AND deleted_at IS NULL
    `).get(req.params.serviceId, EMPRESA_CON_GRUPOS);
    if (!row) return res.status(404).json({ error: "Servicio no encontrado" });

    const sid = String(Math.trunc(Number(row.id)));
    const elegidos = db.prepare(`SELECT rubro_id FROM servicio_rubros WHERE service_id = ?`).all(sid).map((r) => Number(r.rubro_id));
    const excepciones = db.prepare(`SELECT product_id AS productId, tipo FROM servicio_excepciones WHERE service_id = ?`).all(sid);

    res.json({
      ok: true,
      servicio: { id: row.id, name: row.name },
      definido: row.rubros_definidos != null,
      rubros: elegidos,
      disponibles: listarRubros().filter((r) => r.porServicio),
      excepciones,
    });
  } catch (e) {
    console.error("GET /admin/servicio-rubros error:", e?.message || e);
    res.status(500).json({ error: "No se pudo leer la regla del servicio" });
  }
});

router.put("/servicio-rubros/:serviceId", mustBeAdmin, (req, res) => {
  try {
    if (!soloKazaro(req, res)) return;
    const existe = db.prepare(`SELECT 1 FROM Servicios WHERE CAST(ServiciosID AS INTEGER) = CAST(? AS INTEGER) AND empresa_id = ? AND deleted_at IS NULL`)
      .get(req.params.serviceId, EMPRESA_CON_GRUPOS);
    if (!existe) return res.status(404).json({ error: "Servicio no encontrado" });

    let rubros = null;
    if (Array.isArray(req.body?.rubros)) {
      const validos = new Set(listarRubros().filter((r) => r.porServicio).map((r) => r.id));
      rubros = [...new Set(req.body.rubros.map(Number))].filter((id) => validos.has(id));
    }
    // Por defecto sólo completa: no le saca a un servicio lo que ya tenía.
    const cambio = definirRubrosDeServicio(req.params.serviceId, rubros, {
      quitarSobrantes: req.body?.quitarSobrantes === true,
    });
    res.json({ ok: true, ...(cambio || { agregados: 0, quitados: 0 }) });
  } catch (e) {
    console.error("PUT /admin/servicio-rubros error:", e?.message || e);
    res.status(500).json({ error: "No se pudo guardar la regla del servicio" });
  }
});

/* =========================
   Actividad: quién hizo qué
   ========================= */
router.get("/actividad", mustBeAdmin, (req, res) => {
  try {
    const empresaId = req.user?.empresaId ?? 1;
    const dia = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : null);
    const desde = dia(req.query.desde), hasta = dia(req.query.hasta);
    const filtros = ["empresa_id = ?"], params = [empresaId];
    if (req.query.usuario) { filtros.push("usuario = ?"); params.push(String(req.query.usuario)); }
    // Los días son argentinos; la base guarda UTC (03:00 UTC = 00:00 en Argentina).
    if (desde) { filtros.push("fecha >= ?"); params.push(`${desde} 03:00:00`); }
    if (hasta) { filtros.push("fecha < datetime(?, '+1 day')"); params.push(`${hasta} 03:00:00`); }
    const where = filtros.join(" AND ");
    const filas = db.prepare(`SELECT id, fecha, usuario, metodo, ruta, estado FROM actividad WHERE ${where} ORDER BY id DESC LIMIT ?`)
      .all(...params, Math.min(Number(req.query.limit) || 500, 2000));
    const usuarios = db.prepare(`SELECT DISTINCT usuario FROM actividad WHERE empresa_id = ? AND usuario IS NOT NULL ORDER BY usuario COLLATE NOCASE`)
      .pluck().all(empresaId);
    res.json({ ok: true, filas, usuarios });
  } catch (e) {
    console.error("[admin] GET /actividad error:", e?.message || e);
    res.status(500).json({ error: "No se pudo cargar la actividad" });
  }
});

/* =========================
   Historial de cambios de productos
   ========================= */

router.get("/products/history", mustBeAdmin, (req, res) => {
  try {
    ensureProductHistorialTable();
    const { productId, campo, tipo,motivo, from, to, q, limit = 500 } = req.query;
    // El historial no tiene empresa: se toma la del insumo, así cada una ve lo suyo.
    let sql = `SELECT * FROM ProductoHistorial WHERE product_id IN (SELECT CAST(ProductID AS TEXT) FROM Productos WHERE empresa_id = ?)`;
    const params = [req.user?.empresaId ?? 1];
    if (productId) { sql += ` AND CAST(product_id AS TEXT) = CAST(? AS TEXT)`; params.push(productId); }
    if (campo && campo !== "todos") { sql += ` AND campo = ?`; params.push(campo); }
    if (tipo && tipo !== "todos") { sql += ` AND tipo = ?`; params.push(tipo); }
    if (motivo && motivo !== "todos") {sql += ` AND motivo = ?`; params.push(motivo);}
    if (from) { sql += ` AND fecha >= ?`; params.push(String(from).trim() + " 00:00:00"); }
    if (to) { sql += ` AND fecha <= ?`; params.push(String(to).trim() + " 23:59:59"); }
    if (q && String(q).trim().length >= 2) { const like = `%${String(q).trim()}%`; sql += ` AND (product_name LIKE ? OR product_code LIKE ?)`; params.push(like, like); }
    sql += ` ORDER BY fecha DESC LIMIT ?`;
    params.push(Math.min(Number(limit) || 500, 2000));
    const rows = db.prepare(sql).all(...params);
    return res.json({ ok: true, total: rows.length, rows });
  } catch (e) {
    console.error("[admin] GET /products/history error:", e?.message || e);
    return res.status(500).json({ error: "No se pudo cargar el historial" });
  }
});

router.get("/products/history/summary", mustBeAdmin, (req, res) => {
  try {
    ensureProductHistorialTable();
    const { from, to, campo = "todos" } = req.query;
    let where = `WHERE product_id IN (SELECT CAST(ProductID AS TEXT) FROM Productos WHERE empresa_id = ?)`;
    const params = [req.user?.empresaId ?? 1];
    if (campo && campo !== "todos") { where += ` AND campo = ?`; params.push(campo); }
    if (from) { where += ` AND fecha >= ?`; params.push(String(from).trim() + " 00:00:00"); }
    if (to) { where += ` AND fecha <= ?`; params.push(String(to).trim() + " 23:59:59"); }

    const rows = db.prepare(`
      SELECT product_id, MAX(product_name) AS nombre, MAX(product_code) AS codigo, campo,
        COUNT(*) AS total_cambios,
        MIN(CASE WHEN valor_anterior IS NOT NULL THEN valor_anterior END) AS valor_inicial,
        MAX(valor_nuevo) AS valor_final,
        SUM(CASE WHEN diferencia > 0 THEN diferencia ELSE 0 END) AS total_aumentos,
        SUM(CASE WHEN diferencia < 0 THEN ABS(diferencia) ELSE 0 END) AS total_bajas,
        SUM(diferencia) AS variacion_neta, MIN(fecha) AS primer_cambio, MAX(fecha) AS ultimo_cambio
      FROM ProductoHistorial ${where}
      GROUP BY product_id, campo ORDER BY total_cambios DESC, nombre ASC LIMIT 500
    `).all(...params);
    return res.json({ ok: true, total: rows.length, rows });
  } catch (e) {
    console.error("[admin] GET /products/history/summary error:", e?.message || e);
    return res.status(500).json({ error: "No se pudo cargar el resumen" });
  }
});

/* =========================
   Empleados
   ========================= */

/**
 * Valida legajo y DNI del formulario de empleados. Los dos son opcionales,
 * pero no se pueden repetir dentro de la misma empresa: el legajo es la clave
 * con la que 360 identifica al supervisor de un servicio, así que dos
 * empleados con el mismo legajo harían imposible saber a quién asignar.
 *
 * Devuelve { ok, legajo, dni } (null si vienen vacíos) o { ok:false, error }.
 */
function validarLegajoDni(body, empresaId, excluirId = null) {
  const legajo = String(body?.legajo ?? "").trim();
  const dni = normalizarDni(body?.dni);
  if (legajo.length > 30) return { ok: false, status: 400, error: "El legajo no puede superar los 30 caracteres" };
  if (String(body?.dni ?? "").trim() && (dni.length < 7 || dni.length > 8)) {
    return { ok: false, status: 400, error: "El DNI tiene que tener 7 u 8 números" };
  }

  const otros = db.prepare(
    `SELECT EmpleadosID AS id, Nombre, Apellido, legajo, dni FROM Empleados
     WHERE empresa_id = ? AND EmpleadosID <> ?
       AND (COALESCE(TRIM(legajo),'') <> '' OR COALESCE(TRIM(dni),'') <> '')`
  ).all(Number(empresaId), Number(excluirId ?? -1));
  const quien = (e) => `${e.Nombre || ""} ${e.Apellido || ""}`.trim();

  if (legajo) {
    const n = normalizarLegajo(legajo);
    const choque = otros.find((e) => normalizarLegajo(e.legajo) === n);
    if (choque) return { ok: false, status: 409, error: `El legajo ${legajo} ya lo tiene ${quien(choque)} (ID ${choque.id})` };
  }
  if (dni) {
    const choque = otros.find((e) => normalizarDni(e.dni) === dni);
    if (choque) return { ok: false, status: 409, error: `El DNI ${dni} ya lo tiene ${quien(choque)} (ID ${choque.id})` };
  }
  return { ok: true, legajo: legajo || null, dni: dni || null };
}

router.put("/employees/:id", mustBeAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ ok: false, error: "ID inválido" });

    const { nombre, apellido, email, username, password, rolIds, isActive, recibeMail } = req.body ?? {};
    if (!nombre?.trim() || !apellido?.trim()) return res.status(400).json({ ok: false, error: "Nombre y Apellido son obligatorios" });
    if (!username?.trim()) return res.status(400).json({ ok: false, error: "El username es obligatorio" });
    if (!email?.trim()) return res.status(400).json({ ok: false, error: "El email es obligatorio" });

    const empresaId    = req.user?.empresaId ?? 1;
    const empCols      = db.prepare("PRAGMA table_info(Empleados)").all().map(c => c.name.toLowerCase());
    const hasEmpresa   = empCols.includes("empresa_id");
    const empresaWhere = hasEmpresa ? ` AND empresa_id = ${Number(empresaId)}` : "";

    const existing = db.prepare(`
      SELECT EmpleadosID FROM Empleados
      WHERE (LOWER(TRIM(username)) = LOWER(TRIM(?)) OR LOWER(TRIM(Email)) = LOWER(TRIM(?)))
      AND EmpleadosID <> ?${empresaWhere} LIMIT 1
    `).get(username.trim(), email.trim(), id);
    if (existing) return res.status(409).json({ ok: false, error: "Ya existe otro empleado con ese username o email" });

    if (hasEmpresa) {
      const owner = db.prepare(`SELECT empresa_id FROM Empleados WHERE EmpleadosID = ?`).get(id);
      if (!owner || Number(owner.empresa_id) !== Number(empresaId)) return res.status(404).json({ ok: false, error: "Empleado no encontrado" });
    }

    // Legajo y DNI sólo se tocan si vinieron en el pedido: quien edite un
    // empleado sin conocer estos campos no los borra sin querer.
    const traeLegajoDni = req.body && ("legajo" in req.body || "dni" in req.body);
    let ld = null;
    if (traeLegajoDni) {
      ld = validarLegajoDni(req.body, empresaId, id);
      if (!ld.ok) return res.status(ld.status).json({ ok: false, error: ld.error });
    }

    const active = isActive === false || isActive === "false" || isActive === 0 ? 0 : 1;

    if (password?.trim()) {
      const hash = await argon2.hash(password, { type: argon2.argon2id });
      db.prepare(`UPDATE Empleados SET Nombre = ?, Apellido = ?, Email = ?, username = ?, password_hash = ?, password_plain = NULL, is_active = ? WHERE EmpleadosID = ?`)
        .run(nombre.trim(), apellido.trim(), email.trim().toLowerCase(), username.trim().toLowerCase(), hash, active, id);
    } else {
      db.prepare(`UPDATE Empleados SET Nombre = ?, Apellido = ?, Email = ?, username = ?, is_active = ? WHERE EmpleadosID = ?`)
        .run(nombre.trim(), apellido.trim(), email.trim().toLowerCase(), username.trim().toLowerCase(), active, id);
    }
    if (ld) {
      db.prepare(`UPDATE Empleados SET legajo = ?, dni = ? WHERE EmpleadosID = ?`).run(ld.legajo, ld.dni, id);
    }
    // Excepción de avisos por mail. Sólo se toca si vino en el pedido, para
    // no pisarla sin querer desde una pantalla que no la conoce.
    if (recibeMail !== undefined) {
      db.prepare(`UPDATE Empleados SET recibe_mail = ? WHERE EmpleadosID = ?`)
        .run(recibeMail === null ? null : (recibeMail ? 1 : 0), id);
    }

    db.prepare(`DELETE FROM Roles_Empleados WHERE EmpleadoID = ?`).run(id);
    if (Array.isArray(rolIds) && rolIds.length > 0) {
      const insRol = db.prepare(`INSERT OR IGNORE INTO Roles_Empleados (EmpleadoID, RolID) VALUES (?, ?)`);
      for (const rolId of rolIds) if (Number.isFinite(Number(rolId))) insRol.run(id, Number(rolId));
    }
    return res.json({ ok: true, id });
  } catch (e) {
    console.error("PUT /admin/employees/:id error:", e?.message || e);
    return res.status(500).json({ ok: false, error: "No se pudo actualizar el empleado" });
  }
});

router.get("/employees", mustBeAdmin, (req, res) => {
  try {
    const empresaId = req.user?.empresaId ?? 1;
    const empCols   = db.prepare("PRAGMA table_info(Empleados)").all().map(c => c.name.toLowerCase());
    const hasEmpresa = empCols.includes("empresa_id");
    const eFilter    = hasEmpresa ? `WHERE e.empresa_id = ${Number(empresaId)}` : "";

    const rows = db.prepare(`
      SELECT e.EmpleadosID AS id, TRIM(e.Nombre) AS nombre, TRIM(e.Apellido) AS apellido,
        TRIM(e.Email) AS email, TRIM(e.username) AS username, e.is_active, e.password_hash, e.password_plain,
        TRIM(e.legajo) AS legajo, TRIM(e.dni) AS dni, e.recibe_mail,
        GROUP_CONCAT(re.RolID) AS rolIds, GROUP_CONCAT(r.Nombre) AS rolNombres
      FROM Empleados e
      LEFT JOIN Roles_Empleados re ON re.EmpleadoID = e.EmpleadosID
      LEFT JOIN Roles r ON r.RolID = re.RolID
      ${eFilter}
      GROUP BY e.EmpleadosID
      ORDER BY e.Apellido COLLATE NOCASE, e.Nombre COLLATE NOCASE
    `).all();

    return res.json({
      ok: true,
      employees: rows.map((r) => ({
        id: r.id, nombre: r.nombre ?? "", apellido: r.apellido ?? "", email: r.email ?? "", username: r.username ?? "",
        legajo: r.legajo ?? "", dni: r.dni ?? "",
        isActive: r.is_active !== 0 && r.is_active !== "0",
        // null = lo que corresponda a su empresa; 1 = sí; 0 = no.
        recibeMail: r.recibe_mail == null ? null : (Number(r.recibe_mail) === 1),
        tieneHash: !!r.password_hash, tienePlain: !!r.password_plain,
        passwordPendiente: !r.password_hash && !!r.password_plain,
        roles: r.rolIds ? r.rolIds.split(",").map((id, i) => ({ id: Number(id), nombre: r.rolNombres?.split(",")[i] ?? "" })) : [],
      })),
    });
  } catch (e) {
    console.error("GET /admin/employees error:", e?.message || e);
    return res.status(500).json({ ok: false, error: "Error al listar empleados" });
  }
});

router.get("/roles", mustBeAdmin, (_req, res) => {
  try {
    const roles = db.prepare("SELECT RolID AS id, Nombre AS nombre FROM Roles ORDER BY RolID").all();
    return res.json({ ok: true, roles });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "Error al listar roles" });
  }
});

router.delete("/employees/:id", mustBeAdmin, (req, res) => {
  try {
    const empId = Number(req.params.id);
    if (!Number.isFinite(empId) || empId <= 0) return res.status(400).json({ ok: false, error: "ID inválido" });

    const empresaId = req.user?.empresaId ?? 1;
    const empCols   = db.prepare("PRAGMA table_info(Empleados)").all().map(c => c.name.toLowerCase());
    if (empCols.includes("empresa_id")) {
      const owner = db.prepare(`SELECT empresa_id FROM Empleados WHERE EmpleadosID = ?`).get(empId);
      if (!owner || Number(owner.empresa_id) !== Number(empresaId)) return res.status(404).json({ ok: false, error: "Empleado no encontrado" });
    }

    const r = db.prepare("UPDATE Empleados SET is_active = 0 WHERE EmpleadosID = ?").run(empId);
    if (r.changes === 0) return res.status(404).json({ ok: false, error: "Empleado no encontrado" });
    return res.json({ ok: true });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "Error al desactivar empleado" });
  }
});

router.post("/employees", mustBeAdmin, async (req, res) => {
  try {
    const { nombre, apellido, email, username, password, rolIds, isActive } = req.body ?? {};
    const empresaId = req.user?.empresaId ?? 1;

    if (!nombre?.trim() || !apellido?.trim()) return res.status(400).json({ ok: false, error: "Nombre y Apellido son obligatorios" });
    if (!username?.trim()) return res.status(400).json({ ok: false, error: "El username es obligatorio" });
    if (!email?.trim()) return res.status(400).json({ ok: false, error: "El email es obligatorio" });
    if (!password?.trim()) return res.status(400).json({ ok: false, error: "La contraseña es obligatoria" });

    const empCols    = db.prepare("PRAGMA table_info(Empleados)").all().map(c => c.name.toLowerCase());
    const hasEmpresa = empCols.includes("empresa_id");

    const existing = hasEmpresa
      ? db.prepare("SELECT EmpleadosID FROM Empleados WHERE LOWER(TRIM(username)) = LOWER(TRIM(?)) AND empresa_id = ?").get(username.trim(), empresaId)
      : db.prepare("SELECT EmpleadosID FROM Empleados WHERE LOWER(TRIM(username)) = LOWER(TRIM(?))").get(username.trim());
    if (existing) return res.status(409).json({ ok: false, error: "Ya existe un empleado con ese username" });

    const ld = validarLegajoDni(req.body, empresaId);
    if (!ld.ok) return res.status(ld.status).json({ ok: false, error: ld.error });

    const hash   = await argon2.hash(password, { type: argon2.argon2id });
    const active = isActive === false || isActive === "false" || isActive === 0 ? 0 : 1;

    let result;
    if (hasEmpresa) {
      result = db.prepare(`INSERT INTO Empleados (Nombre, Apellido, Email, username, password_hash, password_plain, is_active, empresa_id) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`)
        .run(nombre.trim(), apellido.trim(), email.trim().toLowerCase(), username.trim().toLowerCase(), hash, active, empresaId);
    } else {
      result = db.prepare(`INSERT INTO Empleados (Nombre, Apellido, Email, username, password_hash, password_plain, is_active) VALUES (?, ?, ?, ?, ?, NULL, ?)`)
        .run(nombre.trim(), apellido.trim(), email.trim().toLowerCase(), username.trim().toLowerCase(), hash, active);
    }

    const newId = result.lastInsertRowid;
    if (ld.legajo || ld.dni) {
      db.prepare(`UPDATE Empleados SET legajo = ?, dni = ? WHERE EmpleadosID = ?`).run(ld.legajo, ld.dni, newId);
    }
    if (Array.isArray(rolIds) && rolIds.length > 0) {
      const insRol = db.prepare("INSERT OR IGNORE INTO Roles_Empleados (EmpleadoID, RolID) VALUES (?, ?)");
      for (const rolId of rolIds) { const n = Number(rolId); if (Number.isFinite(n) && n > 0) insRol.run(newId, n); }
    }
    return res.status(201).json({ ok: true, id: Number(newId) });
  } catch (e) {
    console.error("POST /admin/employees error:", e?.message || e);
    return res.status(500).json({ ok: false, error: "Error al crear empleado" });
  }
});

/* =========================
   Producto ⇄ todos los servicios + toggle activo (de main)
   ========================= */

function getSpCols() {
  const cols = db.prepare(`PRAGMA table_info('service_products')`).all().map(c => String(c.name).toLowerCase());
  if (cols.includes("servicioid") && cols.includes("productoid")) return { srv: "ServicioID", prod: "ProductoID" };
  if (cols.includes("servicio_id") && cols.includes("producto_id")) return { srv: "servicio_id", prod: "producto_id" };
  if (cols.includes("service_id") && cols.includes("product_id")) return { srv: "service_id", prod: "product_id" };
  throw new Error("No se reconocen las columnas de service_products");
}

router.post("/products/:productId/assign-all-services", requireAuth, requireRole(["admin","Admin"]), (req, res) => {
  try {
    const { productId } = req.params;
    const { srv, prod } = getSpCols();
    const empresaId = req.user?.empresaId ?? 1;

    const ownerRow = db.prepare(`SELECT empresa_id FROM Productos WHERE CAST(ProductID AS TEXT) = CAST(? AS TEXT)`).get(productId);
    if (!ownerRow || Number(ownerRow.empresa_id) !== Number(empresaId)) return res.status(404).json({ error: "Producto no encontrado" });

    // Los servicios eliminados no se cuentan: asignarles el insumo no sirve de nada.
    const services = serviciosDeLaEmpresa(empresaId);
    const ins = db.prepare(`INSERT OR IGNORE INTO service_products (${srv}, ${prod}) VALUES (?, ?)`);
    const tx = db.transaction(() => { for (const s of services) ins.run(String(s.id), String(productId)); });
    tx();
    return res.json({ ok: true, count: services.length });
  } catch (e) {
    console.error("[assign-all-services] error:", e);
    return res.status(500).json({ error: e.message || "Error interno" });
  }
});

router.post("/products/:productId/remove-all-services", requireAuth, requireRole(["admin","Admin"]), (req, res) => {
  try {
    const { productId } = req.params;
    const { prod } = getSpCols();
    const empresaId = req.user?.empresaId ?? 1;

    const ownerRow = db.prepare(`SELECT empresa_id FROM Productos WHERE CAST(ProductID AS TEXT) = CAST(? AS TEXT)`).get(productId);
    if (!ownerRow || Number(ownerRow.empresa_id) !== Number(empresaId)) return res.status(404).json({ error: "Producto no encontrado" });

    const result = db.prepare(`DELETE FROM service_products WHERE CAST(${prod} AS TEXT) = CAST(? AS TEXT)`).run(String(productId));
    return res.json({ ok: true, removed: result.changes });
  } catch (e) {
    console.error("[remove-all-services] error:", e);
    return res.status(500).json({ error: e.message || "Error interno" });
  }
});

router.put("/products/:id/toggle-active", mustBeAdmin, (req, res) => {
  try {
    const sch = prodSchemaOrThrow();
    const { products } = sch.tables;
    const { prodId } = sch.cols;
    const id = req.params.id;
    const empresaId = req.user?.empresaId ?? 1;

    const current = db.prepare(`SELECT is_active, empresa_id FROM ${products} WHERE CAST(${prodId} AS TEXT) = CAST(? AS TEXT) LIMIT 1`).get(id);
    if (!current) return res.status(404).json({ error: "Producto no encontrado" });
    if (current.empresa_id != null && Number(current.empresa_id) !== Number(empresaId)) return res.status(404).json({ error: "Producto no encontrado" });

    const newVal = current.is_active ? 0 : 1;
    db.prepare(`UPDATE ${products} SET is_active = ? WHERE CAST(${prodId} AS TEXT) = CAST(? AS TEXT)`).run(newVal, id);
    return res.json({ ok: true, is_active: newVal });
  } catch (e) {
    console.error("[toggle-active] error:", e);
    return res.status(500).json({ error: "Error interno" });
  }
});
/* =========================
   Auditoría
   ========================= */

router.get("/audit", mustBeAdmin, (req, res) => {
  try {
    const empresaId = req.user?.empresaId ?? 1;
    const limit = Math.min(Number(req.query.limit) || 200, 1000);
    const rows = db.prepare(`
      SELECT id, usuario, accion, entidad, entidad_id AS entidadId, detalle, fecha
      FROM audit_log
      WHERE empresa_id = ? OR empresa_id IS NULL
      ORDER BY id DESC LIMIT ?
    `).all(empresaId, limit);
    res.json({ ok: true, rows });
  } catch (e) {
    console.error("[admin] GET /audit error:", e?.message || e);
    res.status(500).json({ error: "No se pudo cargar la auditoría" });
  }
});

router.post("/products/:id/adjust-stock", mustBeAdmin, (req, res) => {
  try {
    const sch = prodSchemaOrThrow();
    const { products } = sch.tables;
    const { prodId, prodName, prodStock, prodCode } = sch.cols;
    const C_STOCK = prodStock ? qid(prodStock) : null;
    if (!C_STOCK) return res.status(400).json({ error: "Sin columna de stock" });

    const id = String(req.params.id);
    const empresaId = req.user?.empresaId ?? 1;
    const delta = Math.trunc(Number(req.body?.delta));
    if (!Number.isFinite(delta) || delta === 0) return res.status(400).json({ error: "Delta inválido" });
    const ajuste = leerMotivoAjuste(req.body);
    if (ajuste.error) return res.status(400).json({ error: ajuste.error });
    const prodCols = db.prepare(`PRAGMA table_info(${products})`).all().map(c => c.name.toLowerCase());
    const hasEmpresa = prodCols.includes("empresa_id");
    const row = db.prepare(`SELECT ${qid(prodName)} AS nombre, ${qid(prodStock)} AS stock${prodCode ? `, ${qid(prodCode)} AS code` : ""}${hasEmpresa ? ", empresa_id" : ""} FROM Productos WHERE ${qid(prodId)} = ?`).get(id);
    if (!row) return res.status(404).json({ error: "Producto no encontrado" });
    if (hasEmpresa && row.empresa_id != null && Number(row.empresa_id) !== Number(empresaId)) return res.status(404).json({ error: "Producto no encontrado" });

    const anterior = Number(row.stock ?? 0);
    const nuevo = anterior + delta;
    if (nuevo < 0) return res.status(400).json({ error: "El stock no puede quedar negativo" });

    db.prepare(`UPDATE Productos SET ${C_STOCK} = ? WHERE ${qid(prodId)} = ?`).run(nuevo, id);
    registrarCambioProducto({ productId: id, nombre: row.nombre, codigo: row.code ?? null, campo: "stock", anterior, nuevo, tipo: "ajuste", usuario: req.user?.username || "admin", motivo: ajuste.motivo, observacion: ajuste.observacion });

    res.json({ ok: true, anterior, nuevo, delta });
  } catch (e) {
    console.error("[admin] adjust-stock:", e?.message || e);
    res.status(500).json({ error: "No se pudo ajustar el stock" });
  }
});

/* =========================
   Flexxus (matcheo de códigos Kazaro/Pazar)
   ========================= */

router.get("/flexxus/match", mustBeAdmin, (req, res) => {
  try {
    const q = String(req.query.q ?? "");
    const estado = String(req.query.estado ?? "");
    const rows = listFlexxusMatch({ q, estado });
    res.json({ ok: true, rows });
  } catch (e) {
    console.error("[admin] GET /flexxus/match error:", e?.message || e);
    res.status(500).json({ error: "No se pudo cargar el matcheo" });
  }
});

router.post("/flexxus/match/refresh", mustBeAdmin, (req, res) => {
  try {
    const result = recomputeFlexxusMatch(req.user?.username || "admin");
    res.json({ ok: true, ...result });
  } catch (e) {
    console.error("[admin] POST /flexxus/match/refresh error:", e?.message || e);
    res.status(500).json({ error: e?.message || "No se pudo recalcular el matcheo" });
  }
});

/* ------------------------------------------------------
   Flexxus: a qué depósito del ERP corresponde cada servicio.
   Sólo Kazaro. Todo esto es consulta y edición del mapeo:
   no manda nada a Flexxus todavía.
   ------------------------------------------------------ */

// El mapeo completo, para la pantalla.
router.get("/flexxus/depositos", mustBeAdmin, (req, res) => {
  try {
    if (!soloKazaro(req, res)) return;
    const estado = ESTADOS_MAPEO.includes(req.query.estado) ? req.query.estado : null;
    const filas = listarMapeoFlexxus(db, {
      busqueda: req.query.q || "",
      estado,
      soloConPedidos: req.query.soloConPedidos === "1",
      limite: Math.min(Number(req.query.limite) || 1000, 2000),
    });
    res.json({
      ok: true,
      rows: filas,
      resumen: resumenMapeoFlexxus(db),
      compartidos: depositosCompartidos(db),
    });
  } catch (e) {
    console.error("GET /admin/flexxus/depositos error:", e?.message || e);
    res.status(500).json({ error: "No se pudo leer el mapeo de depósitos" });
  }
});

// Asignar (o limpiar) el depósito de un servicio. Mandar codigo vacío o null
// significa "lo miramos y no existe en Flexxus", que no es lo mismo que no
// haberlo mirado: por eso se guarda igual.
router.put("/flexxus/depositos/:servicioId", mustBeAdmin, (req, res) => {
  try {
    if (!soloKazaro(req, res)) return;
    const id = Number(req.params.servicioId);
    const existe = db.prepare(
      `SELECT 1 FROM Servicios WHERE ServiciosID = ? AND empresa_id = ? AND deleted_at IS NULL`
    ).get(id, EMPRESA_CON_GRUPOS);
    if (!existe) return res.status(404).json({ error: "Servicio no encontrado" });

    const r = asignarDepositoFlexxus(db, {
      servicioId: id,
      codigoDeposito: req.body?.codigo ?? null,
      nombreDeposito: req.body?.deposito ?? null,
      origen: "manual",
      motivo: req.body?.motivo ?? null,
    });
    if (!r.ok) return res.status(400).json({ error: r.error });

    // Si tenía movimientos esperando un depósito, ahora pueden salir.
    let reencolados = 0;
    if (r.codigoDeposito) {
      try { reencolados = reencolarFlexxus(db, id).reencolados || 0; } catch { /* informativo */ }
    }
    res.json({ ok: true, ...r, reencolados });
  } catch (e) {
    console.error("PUT /admin/flexxus/depositos error:", e?.message || e);
    res.status(500).json({ error: "No se pudo guardar el depósito del servicio" });
  }
});

// Cargar de una vez el archivo de decisiones confirmadas. Lo que ya se
// confirmó a mano no se pisa: esas decisiones mandan.
router.post("/flexxus/depositos/importar", mustBeAdmin, (req, res) => {
  try {
    if (!soloKazaro(req, res)) return;
    const datos = req.body?.mapeos || req.body?.sin_deposito ? req.body : null;
    if (!datos) {
      return res.status(400).json({ error: 'El archivo tiene que traer "mapeos" y/o "sin_deposito".' });
    }
    const r = importarDepositosFlexxus(db, datos);
    res.json({ ok: true, ...r, resumen: resumenMapeoFlexxus(db) });
  } catch (e) {
    console.error("POST /admin/flexxus/depositos/importar error:", e?.message || e);
    res.status(500).json({ error: "No se pudo importar el mapeo" });
  }
});

// La cola de movimientos: cuántos hay en cada estado y los últimos.
router.get("/flexxus/outbox", mustBeAdmin, (req, res) => {
  try {
    if (!soloKazaro(req, res)) return;
    const limite = Math.min(Number(req.query.limite) || 50, 200);
    const rows = db.prepare(`
      SELECT o.id, o.external_id AS externalId, o.pedido_id AS pedidoId, o.servicio_id AS servicioId,
             o.tipo, o.estado, o.intentos, o.ultimo_error AS ultimoError,
             o.numero_mov AS numeroMovimiento, o.creado_at AS creadoAt,
             s.ServicioNombre AS servicio
      FROM flexxus_outbox o
      LEFT JOIN Servicios s ON s.ServiciosID = o.servicio_id
      ORDER BY o.id DESC LIMIT ?`).all(limite);
    res.json({ ok: true, rows, resumen: resumenOutboxFlexxus(db) });
  } catch (e) {
    console.error("GET /admin/flexxus/outbox error:", e?.message || e);
    res.status(500).json({ error: "No se pudo leer la cola de movimientos" });
  }
});

// Probar el acceso a Flexxus. SOLO LEE: se loguea, pide los depósitos y el
// stock del central. No escribe nada, ni acá ni allá. Es lo primero que hay
// que correr el día que lleguen las credenciales.
router.post("/flexxus/probar-conexion", mustBeAdmin, async (req, res) => {
  try {
    if (!soloKazaro(req, res)) return;
    const cfg = configDesdeEnv();
    if (!cfg) {
      return res.status(400).json({
        ok: false,
        error: "Faltan los datos de acceso en el .env del servidor: FLEXXUS_API_URL, FLEXXUS_USER y FLEXXUS_PASS.",
      });
    }
    const resultado = await probarConexion(crearClienteFlexxus(cfg));
    res.json(resultado);
  } catch (e) {
    console.error("POST /admin/flexxus/probar-conexion error:", e?.message || e);
    res.status(500).json({ ok: false, error: e?.message || "No se pudo probar la conexión" });
  }
});

/* ============ Códigos de barra desde Flexxus ============
   Sin código de barras la pistola no sirve, y cargar 429 insumos a mano es
   media jornada. Primero se mira si Flexxus ya los tiene.

   Se hace en dos pasos a propósito: `preview` sólo consulta y arma el plan,
   `aplicar` escribe. Así se ve qué va a pasar ANTES de tocar el catálogo.   */

/** Consulta a Flexxus y arma el plan. No escribe nada. */
router.post("/flexxus/codigos-barra/preview", mustBeAdmin, async (req, res) => {
  try {
    if (!soloKazaro(req, res)) return;
    const cfg = configDesdeEnv();
    if (!cfg) {
      return res.status(400).json({
        ok: false,
        error: "Faltan los datos de acceso en el .env del servidor: FLEXXUS_API_URL, FLEXXUS_USER y FLEXXUS_PASS.",
      });
    }

    const empresaId = req.user?.empresaId ?? 1;
    const insumos = codigosBarra.insumosDeLaApp(db, empresaId);
    const cliente = crearClienteFlexxus(cfg);
    const articulos = codigosBarra.codigosInternos(await leerStock(cliente));
    const { porCodigo, fallados } = await codigosBarra.traerDeFlexxus(cliente, insumos, articulos, { log: console });
    const plan = codigosBarra.planificar(insumos, porCodigo);

    res.json({ ok: true, ...plan, fallados, consultados: porCodigo.size });
  } catch (e) {
    console.error("POST /admin/flexxus/codigos-barra/preview error:", e?.message || e);
    res.status(500).json({ ok: false, error: e?.message || "No se pudo consultar Flexxus" });
  }
});

/**
 * Escribe. Se vuelve a consultar en vez de confiar en lo que mande la
 * pantalla: si no, bastaría con mandar un plan inventado para escribir
 * cualquier código de barras en cualquier insumo.
 */
router.post("/flexxus/codigos-barra/aplicar", mustBeAdmin, async (req, res) => {
  try {
    if (!soloKazaro(req, res)) return;
    const cfg = configDesdeEnv();
    if (!cfg) return res.status(400).json({ ok: false, error: "Falta el acceso a Flexxus en el .env." });

    const empresaId = req.user?.empresaId ?? 1;
    const insumos = codigosBarra.insumosDeLaApp(db, empresaId);
    const cliente = crearClienteFlexxus(cfg);
    const articulos = codigosBarra.codigosInternos(await leerStock(cliente));
    const { porCodigo, fallados } = await codigosBarra.traerDeFlexxus(cliente, insumos, articulos, { log: console });
    const plan = codigosBarra.planificar(insumos, porCodigo);
    const r = codigosBarra.aplicar(db, plan, { empresaId });

    audit({
      empresaId, usuario: req.user?.username || req.user?.email || null,
      accion: "update", entidad: "Producto", entidadId: "codigos-barra",
      detalle: `Códigos de barra desde Flexxus: ${r.escritos} cargados de ${plan.resumen.total} insumos`
        + (r.errores.length ? ` (${r.errores.length} con problema)` : ""),
    });

    res.json({ ok: r.ok, ...r, resumen: plan.resumen, fallados });
  } catch (e) {
    console.error("POST /admin/flexxus/codigos-barra/aplicar error:", e?.message || e);
    res.status(500).json({ ok: false, error: e?.message || "No se pudieron cargar los códigos" });
  }
});

// Stock desde el excel que se exporta a mano en Flexxus
// Una sola ruta. Hay que mirarla siempre antes, porque aplicar pisa el stock de los insumos

router.post("/flexxus/stock/excel", mustBeAdmin, upload.single("file"), (req, res) => {
  try {
    if (!req.file?.buffer) return res.status(400).json({
      error: "Archivo requerido (field: file)"});

    const { filas, columnas, avisos, hoja } = leerExcelFlexxus(req.file.buffer);
    if (!filas.length) {
      return res.status(400).json({ error: "No se pudo leer el Excel", hoja, columnas, avisos});
    }
    res.json({ hoja, columnas, avisos, ...cruceDeStock(req, filas) });
  } catch (e){
    console.error("POST /admin/flexxus/stock/excel error:", e?.message || e);
    res.status(500).json({ error: e?.message || "No se pudo procesar el Excel"});
  }
});

// Lo mismo, pero leyendo el stock del depósito 001 directo de la API de Flexxus.
router.post("/flexxus/stock/api", mustBeAdmin, async (req, res) => {
  try {
    if (!configDesdeEnv()) return res.status(400).json({ error: "Faltan FLEXXUS_API_URL, FLEXXUS_USER o FLEXXUS_PASS en el .env" });
    const leidas = await leerStock(crearClienteFlexxus(configDesdeEnv()));
    const filas = leidas.map(({ code, stock }) => ({ code, stock }));
    if (!filas.length) return res.status(502).json({ error: "Flexxus no devolvió stock del depósito central" });
    // El mismo freno que la sincronización automática: la base de prueba es una
    // copia vieja y aplicarla pisaría el stock real con números de meses atrás.
    if (String(req.query.aplicar || "") === "1") {
      const freno = motivoParaFrenar(leidas, cruceDeStock({ query: { ceros: "1" } }, filas), Date.now());
      if (freno) return res.status(409).json({ error: `No se aplicó: ${freno}. Podés mirar la comparación, pero no aplicarla.` });
    }
    res.json(cruceDeStock(req, filas));
  } catch (e) {
    console.error("POST /admin/flexxus/stock/api error:", e?.message || e);
    res.status(502).json({ error: e?.message || "No se pudo leer el stock de Flexxus" });
  }
});

/** Compara (y con ?aplicar=1 pisa) el stock de la app con filas { code, stock, subdeposito? }. */
export function cruceDeStock(req, filas) {
    const aplicar = String(req.query.aplicar || "") === "1";
    // Los uniformes se manejan aparte y no se tocan con esto: ni los de la app
    // (categoría Uniformes) ni los del subdepósito UNIFORMES de Flexxus.
    const idsUniformes = getProductIdsCategoriasSeparadas();
    const appRows = readAppProducts().filter((p) => !idsUniformes.has(Number(p.productId)));
    const flexRows = filas
      .filter((f) => String(f.subdeposito).toUpperCase() !== "UNIFORMES")
      .map((f) => ({ ...f, stock: stockEntero(f.stock) }));

    // Flexxus no sabe lo que la app descontó y todavía no se cargó allá.
    const corte = corteUtc();
    if (corte) {
      const ajustes = ajustesPorProducto(db, corte);
      const idPorCodigo = new Map(appRows.map((p) => [normalizeCode(p.code), Number(p.productId)]));
      for (const f of flexRows) {
        f.stock = Math.max(0, f.stock - (ajustes.get(idPorCodigo.get(normalizeCode(f.code))) ?? 0));
      }
    }

    const report = buildSyncReport(appRows, flexRows);

    // Bajar un insumo a cero no es sólo un número: createOrder corta con "Sin
    // stock" y nadie puede pedirlo. Por defecto esos quedan afuera y se
    // informan aparte, para decidirlos mirándolos.
    const incluirCeros = String(req.query.ceros || "") === "1";
    const enCero = report.matched.filter(
      (m) => Number(m.stockFlexxus) <= 0 && Number(m.stockApp) > 0
    );
    if (!incluirCeros) {
      const retenidos = new Set(enCero.map((m) => m.productId));
      report.matched = report.matched.filter((m) => !retenidos.has(m.productId));
    }

    const r = applyStockSync(report, { dryRun: !aplicar, usuario: req.user?.username || null });

    return {
      aplicado: !r.dryRun,
      aplicados: r.aplicados,
      incluirCeros,
      resumen: r.resumen,
      uniformesExcluidos: idsUniformes.size,
      sinTocar: r.soloEnApp.map((p) => ({ code: p.code, nombre: p.name, stock: p.stock })),
      // Los que quedarían sin stock: se muestran siempre, se apliquen o no.
      enCero: enCero
        .sort((a, b) => Number(b.stockApp) - Number(a.stockApp))
        .map((m) => ({ code: m.code, nombre: m.nombreApp || m.nombreFlexxus, app: m.stockApp })),
      cambios: r.matched.filter((m) => m.diff !== 0)
        .sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff))
        .map((m) => ({
          code: m.code, nombre: m.nombreApp || m.nombreFlexxus,
          app: m.stockApp, flexxus: m.stockFlexxus, diff: m.diff,
        })),
    };
}

router.use("/empresa", empresaRouter);
export default router;