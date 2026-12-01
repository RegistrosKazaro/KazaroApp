import { useMemo, useState, useEffect } from "react";
import { useParams, Link } from "react-router-dom";
import { useAuth } from "../hooks/useAuth";
import { useCart } from "../hooks/useCart";
import { api } from "../api/client";
import { formatMoney } from "../utils/format";
import { formatoFechaHoraAr } from "../utils/fechas";
import { normalizeText } from "../utils/text";
import AgregarInsumos from "../components/AgregarInsumos";
import { useServiciosConRepetir } from "../hooks/useServiciosConRepetir";
import "../styles/catalog.css";

function useServiceBudget(servicioId) {
  const [settings, setSettings] = useState({ budget: null, maxPct: null });
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let alive = true;

    async function load() {
      if (!servicioId) {
        setSettings({ budget: null, maxPct: null });
        return;
      }
      setLoading(true);
      try {
        const r = await api.get(`/services/${servicioId}/budget`);
        if (alive)
          setSettings({
            budget: r.data?.budget ?? null,
            maxPct: r.data?.maxPct ?? null,
          });
      } catch {
        if (alive) setSettings({ budget: null, maxPct: null });
      } finally {
        setLoading(false);
      }
    }

    load();
    return () => {
      alive = false;
    };
  }, [servicioId]);

  return { ...settings, loading };
}

/** Uniformes: tienen su propio circuito y no consumen el presupuesto del servicio. */
function esUniforme(it) {
  return normalizeText(it?.categoryName) === "uniformes";
}

export default function Cart() {
  const { role } = useParams();
  const { user } = useAuth();
  const { items, add, update, remove, clear, total, service } = useCart();

  // Lo que se está escribiendo en cada cantidad, aparte del carrito. Hace falta
  // para poder dejar el campo vacío mientras se tipea: antes, al borrar el
  // número se corregía a 1 en el acto, y para poner 25 quedaba "125".
  const [borradores, setBorradores] = useState({});

  const escribirCantidad = (it, texto, max) => {
    const soloNumeros = String(texto).replace(/\D/g, "");
    const n = Number(soloNumeros);
    // Si se pasa del stock, se muestra el tope: mismo aviso que antes.
    const tope = max !== undefined ? Math.max(1, max) : Infinity;
    const limpio = soloNumeros && n > tope ? String(tope) : soloNumeros;

    setBorradores((b) => ({ ...b, [it.productId]: limpio }));
    if (limpio !== "" && Number(limpio) >= 1) update(it.productId, Number(limpio));
  };

  // Al salir del campo se descarta el borrador. Si quedó vacío, se vuelve a la
  // última cantidad válida en vez de forzar un 1 que nadie pidió.
  const cerrarCantidad = (it) => {
    setBorradores((b) => {
      const n = { ...b };
      delete n[it.productId];
      return n;
    });
    if (!Number(it.qty) || Number(it.qty) < 1) update(it.productId, 1);
  };

  const [sending, setSending] = useState(false);
  const [errorSend, setErrorSend] = useState("");
  const [remito, setRemito] = useState(null);
  const [note, setNote] = useState("");

  // NUEVO: flag de éxito (para mostrar el cartel aunque falten campos del remito)
  const [orderOk, setOrderOk] = useState(false);

  // Plantillas de pedidos
  const [templates, setTemplates] = useState([]);
  const [tplName, setTplName] = useState("");

  useEffect(() => {
    api.get("/orders/templates").then(({ data }) => setTemplates(data || [])).catch(() => {});
  }, [orderOk]);

  const saveTemplate = async () => {
    const nombre = tplName.trim();
    if (!nombre) return alert("Poné un nombre para la plantilla");
    if (!items.length) return alert("El carrito está vacío");
    try {
      await api.post("/orders/templates", {
        nombre,
        items: items.map((it) => ({ productId: it.productId, name: it.name, price: it.price, qty: it.qty, categoryName: it.categoryName })),
      });
      setTplName("");
      const { data } = await api.get("/orders/templates");
      setTemplates(data || []);
      alert("Plantilla guardada");
    } catch { alert("No se pudo guardar la plantilla"); }
  };

  const loadTemplate = (tpl) => {
    clear();
    tpl.items.forEach((it) => add({ productId: it.productId, name: it.name, price: it.price, qty: it.qty, categoryName: it.categoryName }));
  };

  const deleteTemplate = async (id) => {
    if (!confirm("¿Borrar esta plantilla?")) return;
    await api.delete(`/orders/templates/${id}`);
    setTemplates((prev) => prev.filter((t) => t.id !== id));
  };

  // Modo supervisor según la URL (/app/supervisor/...)
  const isSupervisorRoute = useMemo(
    () => String(role || "").toLowerCase().includes("super"),
    [role]
  );
  // Agregar insumos desde el carrito: sólo servicios habilitados (Río Cuarto, 16/11/2026).
  const conRepetir = useServiciosConRepetir();

  const userLabel = useMemo(() => {
    if (!user) return "";
    const u = user;
    return [u?.nombre, u?.apellido, `(${u?.username || ""})`]
      .filter(Boolean)
      .join(" ");
  }, [user]);

  // Presupuesto del servicio SOLO en modo supervisor
  const { budget, maxPct } = useServiceBudget(
    isSupervisorRoute ? service?.id : null
  );

  const nf = { format: formatMoney };

  // Los uniformes NO cuentan para el presupuesto del servicio: se pueden
  // pedir aunque lo superen. Es la misma regla que aplica el servidor al
  // crear el pedido (createOrder en db.js); antes el carrito sumaba todo y
  // bloqueaba el botón de enviar aunque el servidor lo hubiera aceptado.
  // Un carrito viejo sin categoría cuenta como insumo (lo prudente).
  const totalPresupuestable = useMemo(
    () => items.reduce((s, it) => (esUniforme(it) ? s : s + Number(it.price || 0) * Number(it.qty || 1)), 0),
    [items]
  );
  const esPedidoUniformes = items.length > 0 && items.every(esUniforme);

  const usagePct = useMemo(() => {
    if (!isSupervisorRoute) return null;
    if (!service) return null;
    if (!budget || budget <= 0) return null;
    return (Number(totalPresupuestable) / Number(budget)) * 100;
  }, [totalPresupuestable, budget, isSupervisorRoute, service]);

  const maxPctAllowed = useMemo(() => {
    if (!isSupervisorRoute) return null;
    const pctNum = Number(maxPct);
    if (!Number.isFinite(pctNum) || pctNum <= 0) return null;
    return pctNum;
  }, [maxPct, isSupervisorRoute]);

  const overLimit =
    usagePct != null && maxPctAllowed != null && usagePct > maxPctAllowed;

  async function sendOrder() {
    setSending(true);
    setErrorSend("");
    setRemito(null);
    setOrderOk(false);

    try {
      const payload = {
        rol: role,
        nota: String(note || "").trim(),
        items: items.map((it) => ({
          productId: it.productId,
          qty: it.qty,
        })),
        // Solo mandamos servicio cuando está en panel de supervisor
        servicioId: isSupervisorRoute ? service?.id ?? null : null,
        servicioName: isSupervisorRoute ? service?.name ?? null : null,
      };

      const res = await api.post("/orders", payload);

      // Marcamos éxito aunque el remito venga incompleto
      setOrderOk(true);

      // Guardamos remito si vino
      setRemito(res.data?.remito || null);

      // Vaciar nota y carrito al enviar: evita que se reenvíe el mismo pedido
      // dos veces. Al quedar sin ítems, el botón "Enviar pedido" se deshabilita.
      setNote("");
      clear();
    } catch (e) {
      setOrderOk(false);
      setErrorSend(e?.response?.data?.error || "No se pudo enviar el pedido");
    } finally {
      setSending(false);
    }
  }

  const showRemitoSection = orderOk || remito;

  const successBoxStyle = {
    border: "1px solid rgba(34,197,94,.35)",
    background: "rgba(34,197,94,.10)",
    borderRadius: 12,
    padding: 12,
    display: "flex",
    gap: 10,
    alignItems: "center",
    marginBottom: 10,
  };

  const checkBadgeStyle = {
    width: 28,
    height: 28,
    borderRadius: 999,
    background: "rgba(34,197,94,.20)",
    display: "grid",
    placeItems: "center",
    fontWeight: 900,
  };

  return (
    <div className="catalog carrito">
      <header className="pantalla-cabecera">
        <div>
          <h2>Carrito</h2>
          <p className="pantalla-sub">
            {items.length === 1 ? "1 insumo" : `${items.length} insumos`} · {userLabel}
          </p>
        </div>
      </header>

      {/* Servicio y presupuesto */}
      {isSupervisorRoute && !(showRemitoSection && items.length === 0) && (
      <section className="tarjeta carrito-servicio">

        {/* Servicio SOLO en panel de supervisor */}
        {isSupervisorRoute && service && (
          <div>
            <strong>Servicio:</strong> {service?.name}{" "}
            <small>(ID: {service?.id})</small>{" "}
            <>
              • <Link to="/app/supervisor/services">cambiar</Link>
            </>
          </div>
        )}

        {isSupervisorRoute && !service && (
          <div className="carrito-sin-servicio">
            <strong>⚠️ Servicio:</strong> <em>no seleccionado</em> —{" "}
            <Link to="/app/supervisor/services">elegir antes de enviar</Link>
          </div>
        )}

        {/* % de presupuesto usado SOLO en modo supervisor. Un pedido de
            uniformes no cuenta para el presupuesto: se aclara en vez del %. */}
        {isSupervisorRoute && service && esPedidoUniformes && (
          <div>
            <span className="budget-chip ok">Pedido de uniformes: no cuenta para el presupuesto</span>
          </div>
        )}
        {isSupervisorRoute && service && !esPedidoUniformes && usagePct != null && (
          <div className="carrito-presupuesto">
            <span className={`budget-chip ${overLimit ? "over" : "ok"}`}>
              {usagePct.toFixed(2)}%
            </span>
            <span className="pantalla-sub">del presupuesto del servicio</span>
          </div>
        )}
      </section>
      )}

      {/* Plantillas de pedidos */}
      <section className="state" style={{ marginBottom: 12, display: "none" }}>
        <div style={{ fontWeight: 700, marginBottom: 8 }}>Plantillas de pedidos</div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
          <input
            className="input"
            placeholder="Nombre de la plantilla…"
            value={tplName}
            onChange={(e) => setTplName(e.target.value)}
            style={{ flex: 1, minWidth: 180 }}
          />
          <button className="btn" onClick={saveTemplate} disabled={!items.length}>
            Guardar carrito como plantilla
          </button>
        </div>
        {templates.length === 0 ? (
          <div style={{ fontSize: 13, opacity: 0.7 }}>No tenés plantillas guardadas.</div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {templates.map((tpl) => (
              <div key={tpl.id} style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "space-between" }}>
                <div style={{ minWidth: 0 }}>
                  <strong>{tpl.nombre}</strong>{" "}
                  <small style={{ opacity: 0.7 }}>({tpl.items?.length || 0} productos)</small>
                </div>
                <div style={{ display: "flex", gap: 6 }}>
                  <button className="pill" onClick={() => loadTemplate(tpl)}>Cargar</button>
                  <button className="pill danger" onClick={() => deleteTemplate(tpl.id)}>Borrar</button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {items.length === 0 ? (
        // Tras enviar, el carrito queda vacío pero se muestra la confirmación
        // más abajo; en ese caso no repetimos el mensaje de carrito vacío.
        showRemitoSection ? null : (
          <div className="vacio">
            <strong>Tu carrito está vacío</strong>
            <span>Agregá insumos desde el catálogo para armar el pedido.</span>
            <Link className="btn" to={`/app/${role}/${isSupervisorRoute && !service ? "services" : "products"}`}>
              {isSupervisorRoute && !service ? "Elegir servicio" : "Ver insumos"}
            </Link>
          </div>
        )
      ) : (
        <div className="carrito-columnas">
          <div className="carrito-lista">
          <table className="sup-table">
            <thead>
              <tr>
                <th>Producto</th>
                <th style={{ width: 120 }}>Precio</th>
                <th style={{ width: 120 }}>Cantidad</th>
                <th style={{ width: 120 }}>Subtotal</th>
                <th style={{ width: 80 }}></th>
              </tr>
            </thead>
            <tbody>
              {items.map((it) => {
                const sub = Number(it.price || 0) * Number(it.qty || 1);
                const max = Number.isFinite(Number(it.stock))
                  ? Number(it.stock)
                  : undefined;
                const sinStock = max !== undefined && max <= 0;

                return (
                  <tr key={it.productId}>
                    <td>
                      {it.name}
                      {max !== undefined && (
                        <div className="carrito-stock">
                          {sinStock ? "Sin stock" : `Stock disponible: ${max}`}
                        </div>
                      )}
                    </td>
                    <td className="mono">{nf.format(Number(it.price || 0))}</td>
                    <td>
                      <input
                        type="number"
                        min="1"
                        {...(max !== undefined ? { max: Math.max(1, max) } : {})}
                        step="1"
                        className="qty-input"
                        value={borradores[it.productId] ?? it.qty}
                        onChange={(e) => escribirCantidad(it, e.target.value, max)}
                        onBlur={() => cerrarCantidad(it)}
                        disabled={sinStock}
                        aria-label={`Cantidad de ${it.name}`}
                      />
                    </td>
                    <td className="mono">{nf.format(sub)}</td>
                    <td>
                      <button type="button" className="btn" onClick={() => remove(it.productId)} aria-label={`Quitar ${it.name}`}>
                        Quitar
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          {/* Sumar insumos sin volver al catálogo: sobre todo al repetir un
              pedido, que llega acá ya cargado. */}
          {(!isSupervisorRoute || conRepetir.has(Number(service?.id))) && (
            <AgregarInsumos
              serviceId={isSupervisorRoute ? service?.id ?? null : null}
              cartItems={items}
              onAdd={add}
              disabled={isSupervisorRoute && !service?.id}
            />
          )}

          </div>

          <aside className="tarjeta carrito-resumen" aria-label="Resumen del pedido">
            <h3>Resumen</h3>
            <div className="carrito-total">
              <span>Total</span>
              <strong>{nf.format(total)}</strong>
            </div>

          {/* Nota del pedido */}
          <div>
            <label htmlFor="order-note">
              Nota del pedido (opcional)
            </label>
            <textarea
              id="order-note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Ej.: Entregar en guardia, embalaje especial, referencias internas, etc."
              rows={3}
            />
          </div>

            <button
  type="button"
  className="btn carrito-enviar"
  onClick={sendOrder}
  disabled={sending || items.length === 0 || overLimit || (isSupervisorRoute && !service?.id)}
  title={
    isSupervisorRoute && !service?.id
      ? "Tenés que elegir un servicio antes de enviar el pedido"
      : overLimit
      ? `El pedido excede el ${maxPctAllowed ?? ""}% del presupuesto del servicio`
      : ""
  }
>
  {sending
    ? "Enviando…"
    : isSupervisorRoute && !service?.id
    ? "Elegí un servicio primero"
    : overLimit
    ? `Excede ${maxPctAllowed ?? ""}% del presupuesto`
    : "Enviar pedido"}
</button>
            <button type="button" className="carrito-vaciar" onClick={clear}>
              Vaciar carrito
            </button>

          {errorSend && (
            <div className="state error" role="alert">
              {errorSend}
            </div>
          )}
          </aside>
        </div>
      )}

      {/* Confirmación del pedido enviado. Va FUERA del ternario de items porque
          al enviar se vacía el carrito (items = 0), y aun así hay que mostrarla. */}
      {showRemitoSection && (
        <section className="tarjeta carrito-listo">
          {/* % arriba del remito (solo supervisor) */}
          {isSupervisorRoute && usagePct != null && (
            <div style={{ marginBottom: 6 }}>
              <span className={`budget-chip ${overLimit ? "over" : "ok"}`}>
                {usagePct.toFixed(2)}% del presupuesto usado
              </span>
            </div>
          )}

          {/* Cartelito de aprobación */}
          <div style={successBoxStyle}>
            <div style={checkBadgeStyle}>✓</div>
            <div>
              <div style={{ fontWeight: 800, lineHeight: 1.2 }}>
                Pedido enviado con éxito
              </div>
              <div style={{ fontSize: 13, opacity: 0.85 }}>
                El pedido fue registrado y el carrito quedó vacío. No hace falta volver a enviarlo.
              </div>
            </div>
          </div>

          <Link className="btn carrito-nuevo" to={`/app/${role}/${isSupervisorRoute ? "services" : "products"}`}>
            Armar un pedido nuevo
          </Link>

          {/* Detalle SOLO si el backend devolvió remito con datos */}
          {remito ? (
            <>
              <h3 style={{ marginTop: 0 }}>Detalle del remito</h3>

              <div>
                <strong>Número:</strong>{" "}
                {remito.numero != null && String(remito.numero).trim()
                  ? remito.numero
                  : "—"}
              </div>

              <div>
                <strong>Fecha:</strong> {formatoFechaHoraAr(remito.fecha) || "—"}
              </div>

              <div>
                <strong>Generado por:</strong>{" "}
                {remito.empleado != null && String(remito.empleado).trim()
                  ? remito.empleado
                  : "—"}
              </div>

              {/* Servicio SOLO cuando vino y estamos en supervisor */}
              {isSupervisorRoute && remito.servicio?.name && (
                <div>
                  <strong>Servicio:</strong> {remito.servicio.name}
                </div>
              )}

              {/* Nota del remito */}
              {remito.nota && remito.nota.trim() && (
                <div style={{ whiteSpace: "pre-wrap" }}>
                  <strong>Nota:</strong> {remito.nota}
                </div>
              )}

              <div>
                <strong>Total:</strong> {nf.format(remito.total || 0)}
              </div>

              {remito.pdfUrl && (
                <div style={{ marginTop: 8 }}>
                  <a
                    className="pill"
                    href={remito.pdfUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Descargar PDF
                  </a>
                </div>
              )}
            </>
          ) : null}
        </section>
      )}
    </div>
  );
}