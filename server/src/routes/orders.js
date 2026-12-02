// server/src/routes/orders.js
import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth.js";
import {
  createOrder, getFullOrder, getEmployeeDisplayName,
  getServiceById, getServiceEmails, getServiceNameById,
  getBudgetSettingsByServiceId, DEFAULT_SERVICE_PCT,
  grupoDeServicio, gastoDelMesDelGrupo, destinoMailDeServicio,
  getUserRoles, listServicesByUser, getUserById, db, idsServiciosConRepetir, registrarCambioProducto,
} from "../db.js";
import { getWarehouseForChildService } from "../warehouses.js";
import { generateRemitoPDFBuffer } from "../utils/remitoPdf.js";
import { generateRemitoXlsxBuffer } from "../utils/remitoXlsx.js";
import { sendMail } from "../utils/mailer.js";
import { listEmpresas, getMailConfigValue } from "../utils/empresa.js";
import { toISO } from "../utils/fechas.js";

// Mail que recibe copia de TODOS los pedidos de servicios hijos de un depósito.
const DEPOSITO_CC_FALLBACK = "gustavo.bacur@kazaro.com.ar";

const router = Router();
const SALTO = String.fromCharCode(10);  // salto de línea para la nota del remito
const pad7 = (n) => String(n ?? "").padStart(7, "0");

// La base guarda UTC. Antes esto le agregaba "-03:00" al string, o sea que lo
// interpretaba como hora argentina, y devolvía el instante adelantado 3 horas.
function sqlLocalToISO(sqlTs) {
  return toISO(sqlTs) || new Date().toISOString();
}

function primaryRole(userId) {
  const roles = (getUserRoles(userId) || []).map((r) => String(r).toLowerCase());
  if (roles.includes("supervisor")) return "supervisor";
  if (roles.includes("administrativo") || roles.includes("admin")) return "administrativo";
  return roles[0] || "administrativo";
}

function normalizeRoleName(v) {
  const s = String(v ?? "").trim().toLowerCase();
  if (s === "supervisor") return "supervisor";
  if (s === "administrativo" || s === "admin") return "administrativo";
  return null;
}

function resolveServiceName(servicioId, hintedName) {
  if (hintedName && String(hintedName).trim()) return String(hintedName).trim();
  const sid = String(servicioId ?? "").trim();
  if (!sid) return "—";
  return getServiceNameById(sid) || getServiceById(sid)?.name || "—";
}

function resolveEmpresaNombre(empresaId) {
  if (!empresaId) return "Kazaro";
  try {
    return listEmpresas().find((e) => e.id === empresaId)?.nombre ?? "Kazaro";
  } catch { return "Kazaro"; }
}

router.post("/", requireAuth, async (req, res) => {
  try {
    const empleadoId    = req.user.id;
    const empresaId     = req.user.empresaId ?? null;
    const empresaNombre = resolveEmpresaNombre(empresaId);

    const asRoleClient = normalizeRoleName(req.body?.asRole ?? req.body?.rol);
    const rolEfectivo  = asRoleClient || primaryRole(empleadoId);

    let { servicioId = null, nota = "", items } = req.body || {};

    if (!Array.isArray(items) || items.length === 0)
      return res.status(400).json({ error: "Faltan items" });

    // No se puede mezclar productos de categoría "Uniformes" con otras categorías
    try {
      const productIds = items.map(it => Number(it.productId)).filter(Boolean);
      if (productIds.length > 0) {
        const placeholders = productIds.map(() => "?").join(",");
        const rows = db.prepare(`
          SELECT c.CategoriaNombre AS catName
          FROM Productos p
          LEFT JOIN Categorias c ON CAST(c.CategoriaID AS TEXT) = CAST(p.CategoriaID AS TEXT)
          WHERE p.ProductID IN (${placeholders})
        `).all(...productIds);
        const norm = s => String(s || "").normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().trim();
        const hasUni   = rows.some(r => norm(r.catName) === "uniformes");
        const hasOther = rows.some(r => norm(r.catName) !== "uniformes");
        if (hasUni && hasOther) {
          return res.status(400).json({
            error: "No se puede mezclar productos de la categoría \"Uniformes\" con otras categorías. Los uniformes deben pedirse por separado."
          });
        }
      }
    } catch (e) {
      console.warn("[orders] valid uniformes mix skipped:", e?.message || e);
    }

    if (rolEfectivo === "supervisor") {
      if (!servicioId) {
        const mios = listServicesByUser(empleadoId);
        if (Array.isArray(mios) && mios.length === 1) servicioId = mios[0].id;
      }
      if (!servicioId) {
        return res.status(400).json({ error: "servicioId es requerido para pedidos de supervisor" });
      }
    } else {
      servicioId = null;
    }

    let budgetSettings = { budget: null, maxPct: DEFAULT_SERVICE_PCT };
    let maxTotalAllowed = null;

    if (rolEfectivo === "supervisor" && servicioId) {
      budgetSettings = getBudgetSettingsByServiceId(servicioId) || budgetSettings;
      if (budgetSettings?.budget > 0) {
        const pct = Number(budgetSettings.maxPct ?? DEFAULT_SERVICE_PCT);
        if (Number.isFinite(pct) && pct > 0)
          maxTotalAllowed = (budgetSettings.budget * pct) / 100;
      }
    }

    // Tope mensual de la bolsa compartida. El tope por pedido de arriba sigue
    // valiendo: este se suma, no lo reemplaza.
    if (rolEfectivo === "supervisor" && servicioId) {
      const grupo = grupoDeServicio(servicioId);
      if (grupo && Number(grupo.presupuesto) > 0) {
        const gastado = gastoDelMesDelGrupo(grupo.padreId);
        const esteTotal = (items || []).reduce(
          (a, i) => a + Number(i?.precio ?? i?.Precio ?? 0) * Number(i?.cantidad ?? i?.Cantidad ?? 0), 0);
        const disponible = Number(grupo.presupuesto) - gastado;
        if (esteTotal > disponible) {
          return res.status(400).json({
            error: `Este pedido supera el presupuesto mensual de ${grupo.padre}.`
              + ` Quedan $${Math.max(0, Math.round(disponible)).toLocaleString("es-AR")} disponibles este mes`
              + ` y el pedido suma $${Math.round(esteTotal).toLocaleString("es-AR")}.`,
            presupuestoGrupo: { padre: grupo.padre, presupuesto: grupo.presupuesto, gastado, disponible },
          });
        }
      }
    }

   let pedidoId;
    try {
      pedidoId = createOrder({ empleadoId, servicioId, nota, items, asRole: rolEfectivo, maxTotalAllowed });
    } catch (err) {
      if (err?.message === "ORDER_OVER_LIMIT") {
        const pct = Number(budgetSettings.maxPct ?? DEFAULT_SERVICE_PCT);
        return res.status(400).json({ error: `El pedido excede el ${pct}% del presupuesto del servicio` });
      }
      throw err;
    }
    // Guardar rol y empresa en el pedido
    const hasEmpresaCol = db.prepare("PRAGMA table_info(Pedidos)").all().some((c) => c.name === "empresa_id");
    if (hasEmpresaCol && empresaId) {
      db.prepare("UPDATE Pedidos SET Rol = ?, empresa_id = ? WHERE PedidoID = ?").run(rolEfectivo, empresaId, Number(pedidoId));
    } else {
      db.prepare("UPDATE Pedidos SET Rol = ? WHERE PedidoID = ?").run(rolEfectivo, Number(pedidoId));
    }

    const pedido = getFullOrder(pedidoId);
    if (!pedido) return res.status(500).json({ error: "No se pudo recuperar el pedido" });

    const nro            = pad7(pedidoId);
    const empleadoNombre = getEmployeeDisplayName(empleadoId) || `Empleado ${empleadoId}`;
    const usuario        = pedido.user || getUserById(empleadoId);
    const rol            = rolEfectivo;
    const sid            = rol === "supervisor" ? String(pedido.ServicioID ?? servicioId ?? "").trim() : "";
    const serviceName    = rol === "supervisor" ? resolveServiceName(sid, pedido?.servicio?.name) : "";
    const total          = Number(pedido.Total || 0);
    const notaFinal      = String(nota || pedido.Nota || "—");

    /* PDF */
    const pedidoParaPdf = {
      ...pedido, rol, empresaNombre,
      servicio: rol === "supervisor" ? { id: sid || null, name: serviceName } : null,
    };

    let buffer = null, filename = `remito_${nro}.pdf`;
    try {
      const out = await generateRemitoPDFBuffer({ pedido: pedidoParaPdf });
      buffer = out.buffer; filename = out.filename || filename;
    } catch (e) { console.warn("[orders] No se pudo generar PDF:", e?.message); }

    // El mismo remito en Excel, también adjunto al mail. Si falla, el mail sale igual con el PDF.
    const adjuntos = buffer ? [{ filename, content: buffer, contentType: "application/pdf" }] : [];
    try {
      const xls = generateRemitoXlsxBuffer({ pedido: pedidoParaPdf });
      adjuntos.push({ filename: xls.filename, content: xls.buffer,
        contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
    } catch (e) { console.warn("[orders] No se pudo generar el Excel:", e?.message); }

/* MAIL */
    let mailStatus = { sent: false, skipped: true };
    try {
      const toArr = rol === "supervisor" && sid ? getServiceEmails(sid) || [] : [];

      // CC al depósito si el servicio es hijo de un warehouse (Kazaro).
      let ccArr = [];
      try {
        if (rol === "supervisor" && sid) {
          const warehouse = getWarehouseForChildService(sid);
          if (warehouse) ccArr = [getMailConfigValue(empresaId, "DEPOSITO_CC", DEPOSITO_CC_FALLBACK)];
        }
      } catch (e) {
        console.warn("[orders] warehouse CC check skipped:", e?.message || e);
      }

      // ¿El pedido tiene productos de categoría "Uniformes"? (solo Kazaro)
      let tieneUniformes = false;
      try {
        if (empresaId === 1) {
          const row = db.prepare(`
            SELECT 1
            FROM PedidoItems i
            JOIN Productos p ON CAST(p.ProductID AS TEXT) = CAST(i.ProductoID AS TEXT)
            JOIN Categorias c ON CAST(c.CategoriaID AS TEXT) = CAST(p.CategoriaID AS TEXT)
            WHERE i.PedidoID = ?
              AND lower(trim(c.CategoriaNombre)) = 'uniformes'
            LIMIT 1
          `).get(Number(pedidoId));
          tieneUniformes = !!row;
        }
      } catch (e) {
        console.warn("[orders] check uniformes skipped:", e?.message || e);
      }

      // Mail que siempre recibe los pedidos de Kazaro (con y sin uniformes)
      const NICOLAS = getMailConfigValue(empresaId, "MAIL_ALWAYS", "nicolas.barcena@kazaro.com.ar");
      const UNIFORMES_TO = getMailConfigValue(empresaId, "MAIL_UNIFORMES_TO", `eugenia.alvarez@kazaro.com.ar,${NICOLAS}`);
      const destinoDelServicio = servicioId ? destinoMailDeServicio(servicioId) : null;

      const mailOpts = {
        // Los uniformes no llevan el CC del depósito: van sólo a UNIFORMES_TO.
        cc: !tieneUniformes && ccArr.length ? ccArr.join(",") : undefined,
        subject: tieneUniformes
          ? `NUEVO PEDIDO DE UNIFORMES #${nro}${serviceName ? ` — ${serviceName}` : ""}`
          : `NUEVO PEDIDO DE INSUMOS #${nro}${serviceName ? ` — ${serviceName}` : ""}`,
        text: `Pedido #${nro} generado.`,
        attachments: adjuntos.length ? adjuntos : undefined,
        displayAsUser: true,
        userName: empleadoNombre,
        userEmail: usuario?.email || null,
        empresaId,
        empresaNombre,
        // Para poder auditar pedido por pedido si salió el mail. Sin esto el
        // registro los guardaba todos como "general #0".
        entityType: "pedido_nuevo",
        entityId: String(pedidoId),
      };

      if (tieneUniformes) {
        // Canal exclusivo uniformes: SOLO los de UNIFORMES_TO.
        // Va con exclusive (no overrideTo): overrideTo únicamente ignora
        // MAIL_TO, y el mail se seguía colando por el MAIL_CC global, que en
        // Kazaro tiene a german.gonzalez, nicolas.bustos y alejandro.diaz.
        mailOpts.to = UNIFORMES_TO;
        mailOpts.exclusive = true;
      } else if (destinoDelServicio) {
        // Servicio con destinatarios propios: van SOLO esos. exclusive para
        // que no se cuele por el MAIL_CC global, como pasaba con uniformes.
        mailOpts.to = destinoDelServicio;
        mailOpts.exclusive = true;
      } else if (empresaId === 1) {
        // Kazaro sin uniformes: los 4 del .env + nicolas.barcena.
        const baseTo = toArr.length ? [...toArr, NICOLAS] : [NICOLAS];
        mailOpts.to = baseTo.join(",");
      } else {
        // Pazar (u otras): igual que hoy.
        mailOpts.to = toArr.length ? toArr.join(",") : undefined;
      }

      const info = await sendMail(mailOpts);
      mailStatus = { sent: true, messageId: info?.messageId, uniformes: tieneUniformes };
    } catch (e) { mailStatus = { sent: false, error: e?.message }; }

    const pdfUrl = `/orders/pdf/${pedidoId}`;
    const remito = {
      numero: nro, fecha: sqlLocalToISO(pedido.Fecha),
      empleado: empleadoNombre, total, nota: notaFinal, pdfUrl,
      servicio: rol === "supervisor" ? { id: sid || null, name: serviceName } : null,
    };

    return res.status(201).json({ ok: true, pedidoId, remito, rol: rolEfectivo, mail: mailStatus });
  } catch (e) {
    console.error("[orders] POST / error:", e);
    return res.status(500).json({ error: "Error interno" });
  }
});

// El remito de un pedido, en PDF o en Excel: mismos permisos y mismos datos.
router.get("/pdf/:id", requireAuth, (req, res) => remitoDelPedido(req, res, "pdf"));
router.get("/xlsx/:id", requireAuth, (req, res) => remitoDelPedido(req, res, "xlsx"));

async function remitoDelPedido(req, res, formato) {
  const id     = Number(req.params.id);
  const pedido = getFullOrder(id);
  if (!pedido) return res.status(404).end();

  try {
    const ownerRow = db.prepare("SELECT empresa_id FROM Pedidos WHERE PedidoID = ? LIMIT 1").get(id);
    const empresaId = req.user?.empresaId ?? 1;
    if (ownerRow?.empresa_id != null && Number(ownerRow.empresa_id) !== Number(empresaId)) {
      return res.status(404).end();
    }

    const rol  = String(pedido.Rol || "").toLowerCase();
    const sid  = rol === "supervisor" ? String(pedido.ServicioID ?? "").trim() : "";
    const serviceName = rol === "supervisor" ? resolveServiceName(sid, pedido?.servicio?.name) : "";

    let empresaNombre = "Kazaro";
    try {
      if (ownerRow?.empresa_id) empresaNombre = resolveEmpresaNombre(ownerRow.empresa_id);
    } catch {}

    let pedidoParaPdf = {
      ...pedido, rol, empresaNombre,
      servicio: rol === "supervisor" ? { id: sid || null, name: serviceName } : null,
    };

    /* ?solo=pendiente → el remito de la entrega que falta.
       Cuando un pedido se entrega en tandas, el depósito necesita un papel con
       SÓLO lo que queda debiendo, para entregar eso. Es el mismo remito: va con
       el mismo número, porque pertenece al mismo pedido. */
    const soloPendiente = String(req.query?.solo || "").toLowerCase() === "pendiente";
    if (soloPendiente) {
      const items = (pedido.items || [])
        .filter((it) => Number(it.pendiente || 0) > 0)
        .map((it) => ({
          ...it,
          qty: Number(it.pendiente),
          cantidad: Number(it.pendiente),
          pendiente: 0,                       // en este papel ya no queda nada debiendo
          subtotal: Number(it.pendiente) * Number(it.price ?? it.precio ?? 0),
        }));
      if (!items.length) {
        return res.status(409).json({ error: "Este pedido no tiene nada pendiente de entrega." });
      }
      const total = items.reduce((a, it) => a + Number(it.subtotal || 0), 0);
      pedidoParaPdf = {
        ...pedidoParaPdf,
        items, Total: total, entregas: 1, pendienteTotal: 0,
        Nota: [`ENTREGA DE LO QUE QUEDÓ PENDIENTE del remito #${pad7(id)}.`, pedido.Nota]
          .filter(Boolean).join(SALTO),
      };
    }

    if (formato === "xlsx") {
      const { filename, buffer } = generateRemitoXlsxBuffer({ pedido: pedidoParaPdf });
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      return res.send(buffer);
    }
    const { filename, buffer } = await generateRemitoPDFBuffer({ pedido: pedidoParaPdf });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${filename}"`);
    return res.send(buffer);
  } catch (e) {
    console.error(`[orders] GET /${formato}/:id error:`, e);
    return res.status(500).json({ error: formato === "xlsx" ? "No se pudo generar el Excel" : "No se pudo generar el PDF" });
  }
}

// ─── Mis pedidos (supervisor) ────────────────────────────────────────────────
// Qué servicios pueden repetir pedidos y agregar insumos desde el carrito.
router.get("/repetir-servicios", requireAuth, (req, res) => {
  res.json([...idsServiciosConRepetir(req.user?.empresaId ?? 1)]);
});

router.get("/mis-pedidos", requireAuth, async (req, res) => {
  try {
    const empleadoId = req.user.id;

    const pedidos = db.prepare(`
      SELECT
        p.PedidoID   AS id,
        p.EmpleadoID,
        p.Rol        AS rol,
        p.Nota       AS nota,
        p.Total      AS total,
        p.Fecha      AS fecha,
        p.ServicioID,
        p.retiro_at  AS retiroAt,
        COALESCE(p.Status, 'open') AS status
      FROM Pedidos p
      WHERE CAST(p.EmpleadoID AS TEXT) = CAST(? AS TEXT)
        -- rechazar también marca deleted_at, y eso el supervisor lo tiene que ver
        AND (p.deleted_at IS NULL OR p.Status = 'rechazado')
      ORDER BY p.PedidoID DESC
      LIMIT 100
    `).all(String(empleadoId));

    const result = pedidos.map(p => {
      const items = db.prepare(`
        SELECT
          ProductoID AS productId,
          Nombre     AS name,
          Precio     AS price,
          Cantidad   AS qty,
          Subtotal   AS subtotal,
          Codigo     AS code
        FROM PedidoItems
        WHERE PedidoID = ?
        ORDER BY PedidoItemID
      `).all(p.id);

      const servicioNombre = p.ServicioID ? getServiceNameById(p.ServicioID) : null;

      // "retirado" no es un valor de la columna Status: se deriva de retiro_at.
      // Sin esto el front nunca ve status "retirado" y no muestra "Devolver".
      const retirado = p.retiroAt != null && String(p.retiroAt).trim() !== "";
      const status = retirado ? "retirado" : p.status;

      return { ...p, status, items, servicioNombre };
    });

    return res.json(result);
  } catch (e) {
    console.error("[orders] GET /mis-pedidos error:", e);
    return res.status(500).json({ error: "Error interno" });
  }
});
router.get("/templates", requireAuth, (req, res) => {
  const rows = db.prepare(
    "SELECT id, nombre, items_json, created_at FROM order_templates WHERE empleado_id = ? AND (empresa_id = ? OR empresa_id IS NULL) ORDER BY id DESC"
  ).all(req.user.id, req.user.empresaId ?? null);
  res.json(rows.map(r => ({ id: r.id, nombre: r.nombre, items: JSON.parse(r.items_json), created_at: r.created_at })));
});

// Crear plantilla
router.post("/templates", requireAuth, (req, res) => {
  const { nombre, items } = req.body || {};
  if (!nombre || !Array.isArray(items) || !items.length)
    return res.status(400).json({ error: "Faltan nombre o items" });
  const info = db.prepare(
    "INSERT INTO order_templates (empresa_id, empleado_id, nombre, items_json) VALUES (?, ?, ?, ?)"
  ).run(req.user.empresaId ?? null, req.user.id, String(nombre).trim(), JSON.stringify(items));
  res.json({ ok: true, id: info.lastInsertRowid });
});

// Borrar plantilla
router.delete("/templates/:id", requireAuth, (req, res) => {
  db.prepare("DELETE FROM order_templates WHERE id = ? AND empleado_id = ?").run(Number(req.params.id), req.user.id);
  res.json({ ok: true });
});
router.get("/notifications", requireAuth, (req, res) => {
  const rows = db.prepare(
    "SELECT id, tipo, titulo, cuerpo, leida, link, created_at FROM notifications WHERE empleado_id = ? ORDER BY id DESC LIMIT 50"
  ).all(req.user.id);
  const unread = rows.filter(r => !r.leida).length;
  res.json({ rows, unread });
});

router.put("/notifications/:id/read", requireAuth, (req, res) => {
  db.prepare("UPDATE notifications SET leida = 1 WHERE id = ? AND empleado_id = ?").run(Number(req.params.id), req.user.id);
  res.json({ ok: true });
});

router.put("/notifications/read-all", requireAuth, (req, res) => {
  db.prepare("UPDATE notifications SET leida = 1 WHERE empleado_id = ?").run(req.user.id);
  res.json({ ok: true });
});
router.get("/:id/returnable", requireAuth, (req, res) => {
  try {
    const pedidoId = Number(req.params.id);

    const empresaId = req.user?.empresaId ?? 1;
    const owner = db.prepare(`SELECT empresa_id FROM Pedidos WHERE PedidoID = ? LIMIT 1`).get(pedidoId);
    if (!owner) return res.status(404).json({ error: "Pedido no encontrado" });
    if (owner.empresa_id != null && Number(owner.empresa_id) !== Number(empresaId)) return res.status(404).json({ error: "Pedido no encontrado" });

    const items = db.prepare(`SELECT ProductoID AS productId, Nombre AS name, Codigo AS code, SUM(Cantidad) AS pedido FROM PedidoItems WHERE PedidoID = ? GROUP BY ProductoID, Nombre, Codigo`).all(pedidoId);
    const dev = db.prepare(`SELECT producto_id, SUM(cantidad) AS devuelto FROM devoluciones WHERE pedido_id = ? AND estado IN ('pendiente','aprobada') GROUP BY producto_id`).all(pedidoId);
    const devMap = new Map(dev.map((d) => [String(d.producto_id), d.devuelto]));
    const rows = items.map((it) => {
      const devuelto = Number(devMap.get(String(it.productId)) || 0);
      return { ...it, pedido: Number(it.pedido), devuelto, disponible: Math.max(0, Number(it.pedido) - devuelto) };
    });
    res.json({ ok: true, items: rows });
  } catch (e) {
    console.error("[returnable]", e?.message || e);
    res.status(500).json({ error: "No se pudo cargar el pedido" });
  }
});

// Crear devolución — DEPÓSITO o admin.
// Desde el 01/10/2026 el supervisor ya no devuelve: trae el remito al depósito
// y el depósito la carga desde su panel (POST /deposito/devoluciones), que
// además suma el stock en el momento. Esta ruta queda para compatibilidad y
// deja la devolución pendiente de aprobar.
/**
 * Registra una devolución. Acepta un insumo suelto (pedidoId, productoId,
 * cantidad, motivo) o VARIOS de una vez en `items`, para que el supervisor no
 * tenga que repetir la operación insumo por insumo.
 * Es todo o nada: si una línea falla, no se guarda ninguna.
 */
router.post("/returns", requireAuth, requireRole(["deposito", "admin"]), (req, res) => {
  try {
    const { pedidoId, productoId, cantidad, motivo, items } = req.body || {};
    const pid = Number(pedidoId);
    if (!pid) return res.status(400).json({ error: "Datos inválidos" });

    const lineas = Array.isArray(items) && items.length
      ? items
      : [{ productoId, cantidad, motivo }];

    const empresaId = req.user?.empresaId ?? 1;
    const pedOwner = db.prepare(`SELECT empresa_id, Status, retiro_at FROM Pedidos WHERE PedidoID = ?`).get(pid);
    if (!pedOwner) return res.status(404).json({ error: "Pedido no encontrado" });
    if (pedOwner.empresa_id != null && Number(pedOwner.empresa_id) !== Number(empresaId)) return res.status(404).json({ error: "Pedido no encontrado" });

    // La devolución recién se habilita cuando el pedido ya fue retirado: es cuando
    // el stock realmente se descontó, así que devolver vuelve a sumar algo que se
    // restó. Antes de eso no se puede (no habría stock que reponer).
    const retirado = pedOwner.retiro_at != null && String(pedOwner.retiro_at).trim() !== "";
    if (!retirado) {
      return res.status(400).json({ error: "El pedido debe estar retirado antes de poder devolver insumos." });
    }

    // Se valida TODO antes de guardar nada.
    const validadas = [];
    for (const l of lineas) {
      const prod = Number(l?.productoId ?? l?.productId);
      const cant = Math.trunc(Number(l?.cantidad));
      const mot = String(l?.motivo || "").trim();
      if (!prod || !Number.isFinite(cant) || cant <= 0) return res.status(400).json({ error: "Datos inválidos" });
      if (!mot) return res.status(400).json({ error: "El motivo es obligatorio" });

      const pedItem = db.prepare(`SELECT SUM(Cantidad) AS pedido, MAX(Nombre) AS nombre FROM PedidoItems WHERE PedidoID = ? AND ProductoID = ?`).get(pid, prod);
      const yaDev = db.prepare(`SELECT SUM(cantidad) AS d FROM devoluciones WHERE pedido_id = ? AND producto_id = ? AND estado IN ('pendiente','aprobada')`).get(pid, prod);
      const disponible = Number(pedItem?.pedido || 0) - Number(yaDev?.d || 0);
      if (cant > disponible) {
        const nombre = pedItem?.nombre ? ` de ${pedItem.nombre}` : "";
        return res.status(400).json({ error: `Solo se pueden devolver ${disponible} unidades${nombre}` });
      }
      validadas.push({ prod, cant, mot });
    }

    const ins = db.prepare(`INSERT INTO devoluciones (pedido_id, producto_id, cantidad, motivo, empresa_id, solicitante_id, estado) VALUES (?, ?, ?, ?, ?, ?, 'pendiente')`);
    db.transaction(() => {
      for (const v of validadas) ins.run(pid, v.prod, v.cant, v.mot, empresaId, req.user.id);
    })();

    res.json({ ok: true, enviadas: validadas.length });
  } catch (e) {
    console.error("[returns POST]", e?.message || e);
    res.status(500).json({ error: "No se pudo registrar la devolución" });
  }
});

// Listar devoluciones (depósito) — filtro por estado
router.get("/returns", requireAuth, (req, res) => {
  try {
    const estado = String(req.query.estado || "").trim();
    const empresaId = req.user?.empresaId ?? null;
    let sql = `SELECT d.*, p.ProductName AS producto_nombre, p.Code AS producto_codigo FROM devoluciones d LEFT JOIN Productos p ON p.ProductID = d.producto_id WHERE (d.empresa_id = ? OR d.empresa_id IS NULL)`;
    const params = [empresaId];
    if (estado) { sql += ` AND d.estado = ?`; params.push(estado); }
    sql += ` ORDER BY d.id DESC LIMIT 500`;
    const rows = db.prepare(sql).all(...params).map((r) => ({
      ...r,
      solicitante_nombre: r.solicitante_id ? (getEmployeeDisplayName(r.solicitante_id) || null) : null,
    }));
    res.json({ ok: true, rows });
  } catch (e) {
    console.error("[returns GET]", e?.message || e);
    res.status(500).json({ error: "No se pudieron cargar las devoluciones" });
  }
});

// Aprobar devolución (depósito) — suma stock
router.put("/returns/:id/approve", requireAuth, requireRole(["deposito", "admin"]), (req, res) => {
  try {
    const id = Number(req.params.id);
    const d = db.prepare(`SELECT * FROM devoluciones WHERE id = ?`).get(id);
    if (!d) return res.status(404).json({ error: "Devolución no encontrada" });
    const empresaId = req.user?.empresaId ?? 1;
    if (d.empresa_id != null && Number(d.empresa_id) !== Number(empresaId)) return res.status(404).json({ error: "Devolución no encontrada" });
    if (d.estado !== "pendiente") return res.status(400).json({ error: "Ya fue resuelta" });

    const prod = db.prepare(`SELECT Stock, ProductName, Code FROM Productos WHERE ProductID = ?`).get(d.producto_id);
    const nuevo = Number(prod?.Stock || 0) + Number(d.cantidad);
    db.prepare(`UPDATE Productos SET Stock = ? WHERE ProductID = ?`).run(nuevo, d.producto_id);
    registrarCambioProducto({ productId: d.producto_id, nombre: prod?.ProductName, codigo: prod?.Code, campo: "stock",
      anterior: Number(prod?.Stock || 0), nuevo, tipo: "devolucion", usuario: req.user?.username || null });
    db.prepare(`UPDATE devoluciones SET estado = 'aprobada', aprobador_id = ?, fecha_resolucion = datetime('now') WHERE id = ?`).run(req.user.id, id);
    res.json({ ok: true, nuevoStock: nuevo });
  } catch (e) {
    console.error("[returns approve]", e?.message || e);
    res.status(500).json({ error: "No se pudo aprobar" });
  }
});

// Rechazar devolución (depósito)
router.put("/returns/:id/reject", requireAuth, requireRole(["deposito", "admin"]), (req, res) => {
  try {
    const id = Number(req.params.id);
    const d = db.prepare(`SELECT estado, empresa_id FROM devoluciones WHERE id = ?`).get(id);
    if (!d) return res.status(404).json({ error: "No encontrada" });
    const empresaId = req.user?.empresaId ?? 1;
    if (d.empresa_id != null && Number(d.empresa_id) !== Number(empresaId)) return res.status(404).json({ error: "No encontrada" });
    if (d.estado !== "pendiente") return res.status(400).json({ error: "Ya fue resuelta" });
    db.prepare(`UPDATE devoluciones SET estado = 'rechazada', aprobador_id = ?, fecha_resolucion = datetime('now') WHERE id = ?`).run(req.user.id, id);
    res.json({ ok: true });
  } catch (e) {
    console.error("[returns reject]", e?.message || e);
    res.status(500).json({ error: "No se pudo rechazar" });
  }
});
router.get("/pending-approval", requireAuth, (req, res) => {
  try {
    const empresaId = req.user?.empresaId ?? null;
    const rows = db.prepare(`
      SELECT p.PedidoID AS id, p.Total AS total, p.Fecha AS fecha, p.ServicioID AS servicioId,
             s.ServicioNombre AS servicio
      FROM Pedidos p LEFT JOIN Servicios s ON s.ServiciosID = p.ServicioID
      WHERE p.Status = 'pendiente_aprobacion' AND (p.empresa_id = ? OR p.empresa_id IS NULL)
      ${db.prepare("PRAGMA table_info(Pedidos)").all().some(c=>c.name==="deleted_at") ? "AND p.deleted_at IS NULL" : ""}
      ORDER BY p.PedidoID DESC
    `).all(empresaId);
    res.json({ ok: true, rows });
  } catch (e) {
    console.error("[pending-approval]", e?.message || e);
    res.status(500).json({ error: "No se pudieron cargar los pedidos pendientes" });
  }
});
router.put("/pending-approval/:id/approve", requireAuth, requireRole(["deposito", "admin"]), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const empresaId = req.user?.empresaId ?? 1;
    const p = db.prepare(`SELECT Status, empresa_id FROM Pedidos WHERE PedidoID = ?`).get(id);
    if (!p) return res.status(404).json({ error: "Pedido no encontrado" });
    if (p.empresa_id != null && Number(p.empresa_id) !== Number(empresaId)) return res.status(404).json({ error: "Pedido no encontrado" });
    if (p.Status !== "pendiente_aprobacion") return res.status(400).json({ error: "El pedido ya fue resuelto" });

    db.prepare(`UPDATE Pedidos SET Status = NULL WHERE PedidoID = ?`).run(id);

    try {
      const pedido = getFullOrder(id);
      const nro = pad7(id);
      const sid = String(pedido?.ServicioID ?? "").trim();
      const toArr = sid ? getServiceEmails(sid) || [] : [];
      const usuario = pedido?.user || getUserById(pedido?.EmpleadoID);
      if (toArr.length) {
        await sendMail({
          to: toArr.join(","),
          subject: `Pedido #${nro} aprobado`,
          text: `Tu pedido #${nro} fue aprobado y ya está en preparación.`,
          displayAsUser: true,
          userName: getEmployeeDisplayName(pedido?.EmpleadoID) || usuario?.email || "Sistema",
          userEmail: usuario?.email || null,
          empresaId,
          empresaNombre: resolveEmpresaNombre(empresaId),
        });
      }
    } catch (e) { console.warn("[approve mail]", e?.message); }

    res.json({ ok: true });
  } catch (e) {
    console.error("[approve]", e?.message || e);
    res.status(500).json({ error: "No se pudo aprobar" });
  }
});

// Rechazar pedido pendiente (soft-delete)
router.put("/pending-approval/:id/reject", requireAuth, requireRole(["deposito", "admin"]), (req, res) => {
  try {
    const id = Number(req.params.id);
    const empresaId = req.user?.empresaId ?? 1;
    const p = db.prepare(`SELECT Status, empresa_id FROM Pedidos WHERE PedidoID = ?`).get(id);
    if (!p) return res.status(404).json({ error: "Pedido no encontrado" });
    if (p.empresa_id != null && Number(p.empresa_id) !== Number(empresaId)) return res.status(404).json({ error: "Pedido no encontrado" });
    if (p.Status !== "pendiente_aprobacion") return res.status(400).json({ error: "El pedido ya fue resuelto" });
    const hasDel = db.prepare("PRAGMA table_info(Pedidos)").all().some(c=>c.name==="deleted_at");
    if (hasDel) db.prepare(`UPDATE Pedidos SET Status = 'rechazado', deleted_at = datetime('now') WHERE PedidoID = ?`).run(id);
    else db.prepare(`UPDATE Pedidos SET Status = 'rechazado' WHERE PedidoID = ?`).run(id);
    res.json({ ok: true });
  } catch (e) {
    console.error("[reject]", e?.message || e);
    res.status(500).json({ error: "No se pudo rechazar" });
  }
});
export default router;



