// client/src/components/IngresosDeposito.jsx
//
// Ingreso de mercadería: la única pantalla donde el stock SUBE.
//
// Son dos manos a propósito. El depósito controla lo que llegó y carga el
// remito: eso no toca el stock. Después compras compara ese remito con la
// factura del proveedor y la asocia; ahí sube el stock y queda el precio de
// compra. Si las cantidades no coinciden no se asocia, y el sistema dice en qué
// línea difiere: esa diferencia la resuelve una persona.
import { useCallback, useEffect, useState } from "react";
import { api } from "../api/client";
import { formatMoney, formatNumber } from "../utils/format";
import DatosComprobante from "./DatosComprobante";
import BuscadorInsumos from "./BuscadorInsumos";
import { cent, comprobanteParaEnviar, comprobanteVacio, sumaComprobante } from "../utils/comprobanteCompra";

const hoy = () => new Date().toISOString().slice(0, 10);
const errorDe = (e) => e?.response?.data?.error || e?.message || "No se pudo completar la operación";

/* ===== Cargar un remito ya controlado ===== */
function FormRemito({ onListo, onCancelar }) {
  const [proveedorId, setProveedorId] = useState("");
  const [proveedores, setProveedores] = useState([]);
  const [numero, setNumero] = useState("");
  const [fecha, setFecha] = useState(hoy());
  const [observaciones, setObservaciones] = useState("");
  const [items, setItems] = useState([]);
  const [guardando, setGuardando] = useState(false);
  const [err, setErr] = useState("");
  const [ordenes, setOrdenes] = useState([]);
  const [ordenId, setOrdenId] = useState("");

  // El proveedor sale de la ficha: así la factura se controla contra su condición de IVA.
  useEffect(() => {
    api.get("/deposito/proveedores")
      .then(({ data }) => setProveedores((data?.rows ?? []).filter((p) => p.activo)))
      .catch((e) => setErr(errorDe(e)));
  }, []);

  // Órdenes de compra abiertas del proveedor elegido (parte 4).
  useEffect(() => {
    setOrdenes([]); setOrdenId("");
    if (!proveedorId) return;
    let vivo = true;
    api.get("/deposito/ordenes-compra", { params: { estado: "abierta", proveedorId } })
      .then(({ data }) => { if (vivo) setOrdenes(data?.rows ?? []); })
      .catch(() => { if (vivo) setOrdenes([]); });
    return () => { vivo = false; };
  }, [proveedorId]);

  // Elegir la orden completa los insumos con lo que falta recibir; se corrige con lo contado.
  const elegirOrden = (id) => {
    setOrdenId(id);
    const o = ordenes.find((x) => String(x.id) === String(id));
    if (!o) return;
    setItems(o.items.filter((it) => it.pendiente > 0).map((it) => ({
      productoId: it.productoId, nombre: it.nombre, codigo: it.codigo ?? "", stock: null, pedido: it.pendiente, cantidad: it.pendiente,
    })));
  };
  const orden = ordenes.find((x) => String(x.id) === String(ordenId));

  const agregar = (p) => {
    const pid = Number(p.id);
    setItems((prev) => prev.some((it) => it.productoId === pid)
      ? prev.map((it) => it.productoId === pid ? { ...it, cantidad: Number(it.cantidad) + 1 } : it)
      : [...prev, { productoId: pid, nombre: p.name ?? "", codigo: p.code ?? "", stock: Number(p.stock ?? 0), cantidad: 1 }]);
  };

  const puedeGuardar = proveedorId && numero.trim() && items.length > 0
    && items.every((it) => Number(it.cantidad) > 0);

  const guardar = async () => {
    setGuardando(true); setErr("");
    try {
      await api.post("/deposito/ingresos", {
        proveedorId: Number(proveedorId), numero: numero.trim(), fecha, observaciones: observaciones.trim(),
        ordenCompraId: ordenId ? Number(ordenId) : null,
        items: items.map((it) => ({ productoId: it.productoId, cantidad: Math.trunc(Number(it.cantidad)) })),
      });
      onListo(`Remito ${numero.trim()} cargado. El stock sube cuando se asocie la factura.`);
    } catch (e) {
      setErr(errorDe(e));
    } finally { setGuardando(false); }
  };

  return (
    <div className="deposito-items-panel">
      <div className="deposito-items-title">Cargar un remito que ya controlaste</div>

      {err && <div className="state error" style={{ marginBottom: 8 }}>{err}</div>}

      <div className="dev-confirmar">
        <label className="deposito-field" style={{ flex: "1 1 220px" }}>
          <span>Proveedor</span>
          <select className="deposito-search" value={proveedorId} style={{ maxWidth: "none", width: "100%" }}
            onChange={(e) => setProveedorId(e.target.value)}>
            <option value="">{proveedores.length ? "Elegí el proveedor…" : "No hay proveedores: dalos de alta en la pestaña Proveedores"}</option>
            {proveedores.map((p) => <option key={p.id} value={p.id}>{p.razonSocial} · {p.cuit}</option>)}
          </select>
        </label>
        {ordenes.length > 0 && (
          <label className="deposito-field" style={{ flex: "1 1 220px" }}>
            <span>Orden de compra</span>
            <select className="deposito-search" value={ordenId} style={{ maxWidth: "none", width: "100%" }}
              onChange={(e) => elegirOrden(e.target.value)}>
              <option value="">Sin orden de compra</option>
              {ordenes.map((o) => <option key={o.id} value={o.id}>{o.numero} · {o.fecha}{o.entrega === "parcial" ? " · llegó una parte" : ""}</option>)}
            </select>
          </label>
        )}
        <label className="deposito-field" style={{ flex: "0 1 160px" }}>
          <span>N° de remito</span>
          <input className="deposito-search" value={numero} style={{ maxWidth: "none", width: "100%" }}
            onChange={(e) => setNumero(e.target.value)} />
        </label>
        <label className="deposito-field" style={{ flex: "0 1 150px" }}>
          <span>Fecha</span>
          <input className="deposito-search" type="date" value={fecha} style={{ maxWidth: "none", width: "100%" }}
            onChange={(e) => setFecha(e.target.value)} />
        </label>
        <label className="deposito-field" style={{ flex: "1 1 220px" }}>
          <span>Observaciones</span>
          <input className="deposito-search" value={observaciones} placeholder="llegó golpeado, falta un bulto…"
            style={{ maxWidth: "none", width: "100%" }} onChange={(e) => setObservaciones(e.target.value)} />
        </label>
      </div>

      <table className="deposito-items-table" style={{ marginTop: 10 }}>
        <thead>
          <tr>
            <th scope="col">Código</th>
            <th scope="col">Insumo</th>
            <th scope="col" className="numeric" style={{ width: 110 }} title="Lo que contaste que llegó">
              Llegó
            </th>
            <th scope="col" className="numeric" style={{ width: 90 }}>{orden ? "Faltaba" : "Stock hoy"}</th>
            <th scope="col" style={{ width: 40 }}></th>
          </tr>
        </thead>
        <tbody>
          {items.map((it) => (
            <tr key={it.productoId}>
              <td>{it.codigo ? <span className="deposito-code">{it.codigo}</span> : "—"}</td>
              <td>{it.nombre}</td>
              <td className="numeric">
                <input type="number" min="1" value={it.cantidad} style={{ width: 80, textAlign: "right" }}
                  onChange={(e) => setItems((prev) => prev.map((x) =>
                    x.productoId === it.productoId ? { ...x, cantidad: e.target.value } : x))} />
              </td>
              <td className="numeric">{orden ? formatNumber(it.pedido ?? 0) : formatNumber(it.stock ?? 0)}</td>
              <td style={{ textAlign: "center" }}>
                <button type="button" className="pill pill--ghost" title="Quitar"
                  style={{ padding: "2px 8px", color: "#b91c1c" }}
                  onClick={() => setItems((prev) => prev.filter((x) => x.productoId !== it.productoId))}>✕</button>
              </td>
            </tr>
          ))}
          {!items.length && (
            <tr><td colSpan={5} style={{ color: "#6b7280" }}>{orden ? "A esta orden no le falta nada." : "Buscá abajo los insumos que llegaron."}</td></tr>
          )}
        </tbody>
      </table>

      {/* Con orden, sólo lo que pide la orden: lo de afuera va en otro remito. */}
      {orden
        ? <div className="deposito-footnote" style={{ marginTop: 8 }}>Corregí las cantidades con lo que contaste. Lo que no está en {orden.numero} va en otro remito sin orden.</div>
        : <BuscadorInsumos onElegir={agregar} />}

      <div style={{ display: "flex", gap: 10, marginTop: 12, flexWrap: "wrap" }}>
        <span style={{ marginRight: "auto", fontSize: ".85rem", color: "#6b7280" }}>
          Cargar el remito no cambia el stock. Sube cuando compras asocie la factura.
        </span>
        <button type="button" className="pill pill--ghost" onClick={onCancelar} disabled={guardando}>
          Cancelar
        </button>
        <button type="button" className="pill" onClick={guardar} disabled={!puedeGuardar || guardando}>
          {guardando ? "Cargando…" : "Cargar remito"}
        </button>
      </div>
    </div>
  );
}

/** Las líneas de un remito, listas para la tabla de la factura. Arrancan con
 *  la cantidad del remito: compras sólo toca lo que la factura diga distinto. */
const lineasDe = (det) => det.items.map((it) => ({
  itemId: it.id, nombre: it.nombre, ingresoId: det.id, remito: det.numero,
  delRemito: Number(it.cantidad), cantidad: String(it.cantidad), precioUnitario: "",
}));

/* ===== Conciliar la factura: acá sube el stock ===== */
function PanelFactura({ detalle, otros = [], onListo }) {
  const [numeroFactura, setNumeroFactura] = useState("");
  // Remito con ficha de proveedor: la factura va completa. Los viejos, sólo el número.
  const ficha = detalle.ficha;
  const [comp, setComp] = useState(() => (ficha ? comprobanteVacio(ficha) : null));
  const [fechaFactura, setFechaFactura] = useState(hoy());
  const [lineas, setLineas] = useState(() => lineasDe(detalle));
  // Una factura suele cubrir varios remitos del mismo proveedor.
  const [sumados, setSumados] = useState([]);
  const [guardando, setGuardando] = useState(false);
  const [err, setErr] = useState("");
  const [difs, setDifs] = useState([]);

  const ingresoIds = [detalle.id, ...sumados];

  /** Suma o saca un remito de esta factura, trayendo sus líneas al tocarlo. */
  async function alternarRemito(id) {
    setErr("");
    if (sumados.includes(id)) {
      setSumados((prev) => prev.filter((x) => x !== id));
      setLineas((prev) => prev.filter((l) => l.ingresoId !== id));
      return;
    }
    try {
      const { data } = await api.get(`/deposito/ingresos/${id}`);
      setSumados((prev) => [...prev, id]);
      setLineas((prev) => [...prev, ...lineasDe(data)]);
    } catch (e) { setErr(errorDe(e)); }
  }

  const escribir = (itemId, campo, val) =>
    setLineas((prev) => prev.map((l) => (l.itemId === itemId ? { ...l, [campo]: val } : l)));

  const total = lineas.reduce((s, l) => s + (Number(l.cantidad) || 0) * (Number(l.precioUnitario) || 0), 0);
  const comprobanteListo = ficha
    ? comp.puntoVenta && comp.numero && cent(comp.total) > 0 && sumaComprobante(comp) === cent(comp.total)
    : numeroFactura.trim();
  const puedeAsociar = comprobanteListo && lineas.every((l) => Number(l.cantidad) > 0);

  const asociar = async () => {
    const queEntra = ingresoIds.length === 1
      ? `lo del remito ${detalle.numero}`
      : `lo de ${ingresoIds.length} remitos`;
    if (!window.confirm(`Se va a sumar al stock ${queEntra}. ¿Seguir?`)) return;
    setGuardando(true); setErr(""); setDifs([]);
    try {
      const { data } = await api.post(`/deposito/ingresos/${detalle.id}/factura`, {
        ingresoIds, fechaFactura,
        ...(ficha ? { comprobante: comprobanteParaEnviar(comp) } : { numeroFactura: numeroFactura.trim() }),
        lineas: lineas.map((l) => ({
          itemId: l.itemId,
          cantidad: Number(l.cantidad),
          precioUnitario: l.precioUnitario === "" ? null : Number(l.precioUnitario),
        })),
      });
      onListo(`Factura asociada a ${data.remitos === 1 ? "1 remito" : `${data.remitos} remitos`}: `
        + `entraron ${formatNumber(data.unidades)} unidades al stock.`);
    } catch (e) {
      setErr(errorDe(e));
      setDifs(e?.response?.data?.diferencias || []);
    } finally { setGuardando(false); }
  };

  return (
    <div className="deposito-items-panel">
      <div className="deposito-items-title">Conciliar con la factura del proveedor</div>
      <p className="deposito-footnote" style={{ marginTop: 0 }}>
        Remito {detalle.numero} de {detalle.proveedor}.
        {detalle.observaciones ? ` Observaciones: ${detalle.observaciones}` : ""}
      </p>

      {/* Sólo del mismo proveedor: una factura la emite uno solo. */}
      {otros.length > 0 && (
        <fieldset style={{ border: "1px solid #e5e7eb", borderRadius: 8, padding: "6px 10px 8px", marginBottom: 10 }}>
          <legend style={{ fontSize: ".8rem", color: "#4b5563", padding: "0 4px" }}>
            ¿Esta factura cubre más remitos de {detalle.proveedor}?
          </legend>
          {otros.map((o) => (
            <label key={o.id} style={{ display: "inline-flex", alignItems: "center", gap: 6, marginRight: 14, fontSize: ".88rem" }}>
              <input type="checkbox" checked={sumados.includes(o.id)} disabled={guardando}
                onChange={() => alternarRemito(o.id)} />
              <span className="deposito-code">{o.numero}</span>
              <span style={{ color: "#6b7280" }}>{o.fecha} · {formatNumber(o.unidades)} u.</span>
            </label>
          ))}
        </fieldset>
      )}

      {err && (
        <div className="state error" style={{ marginBottom: 8 }}>
          {err}
          {difs.length > 0 && (
            <ul style={{ margin: "4px 0 0 18px" }}>
              {difs.map((d) => {
                const l = lineas.find((x) => x.itemId === d.itemId);
                return (
                  <li key={d.itemId}>
                    {l?.nombre || `línea ${d.itemId}`}
                    {ingresoIds.length > 1 && d.remitoNumero ? ` (remito ${d.remitoNumero})` : ""}
                    : el remito dice {formatNumber(d.remito)}, la factura {formatNumber(d.factura)}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {ficha && <DatosComprobante ficha={ficha} comp={comp} setComp={setComp} disabled={guardando} />}

      <div className="dev-confirmar">
        {!ficha && (
          <label className="deposito-field" style={{ flex: "1 1 200px" }}>
            <span>N° de factura</span>
            <input className="deposito-search" value={numeroFactura} placeholder="A-0001-00001234"
              style={{ maxWidth: "none", width: "100%" }} onChange={(e) => setNumeroFactura(e.target.value)} />
          </label>
        )}
        <label className="deposito-field" style={{ flex: "0 1 150px" }}>
          <span>Fecha de la factura</span>
          <input className="deposito-search" type="date" value={fechaFactura}
            style={{ maxWidth: "none", width: "100%" }} onChange={(e) => setFechaFactura(e.target.value)} />
        </label>
      </div>

      <table className="deposito-items-table" style={{ marginTop: 10 }}>
        <thead>
          {/* Sin columna de código: compras matchea por nombre contra la
              factura de papel, y en el celular cada columna de más empuja los
              campos que hay que tipear fuera de la pantalla. */}
          <tr>
            {ingresoIds.length > 1 && <th scope="col" style={{ width: 110 }}>Remito</th>}
            <th scope="col">Insumo</th>
            <th scope="col" className="numeric" style={{ width: 80 }}
                title="Lo que el depósito contó al recibir, según el remito">Llegó</th>
            <th scope="col" className="numeric" style={{ width: 90 }} title="Lo que dice la factura. Tiene que coincidir con el remito.">
              Factura
            </th>
            <th scope="col" className="numeric" style={{ width: 110 }}>Precio</th>
            <th scope="col" className="numeric">Subtotal</th>
          </tr>
        </thead>
        <tbody>
          {lineas.map((l) => {
            const difiere = Number(l.cantidad) !== l.delRemito;
            return (
              <tr key={l.itemId}>
                {ingresoIds.length > 1 && <td><span className="deposito-code">{l.remito}</span></td>}
                <td>{l.nombre}</td>
                <td className="numeric">{formatNumber(l.delRemito)}</td>
                <td className="numeric">
                  <input type="number" min="1" value={l.cantidad}
                    onChange={(e) => escribir(l.itemId, "cantidad", e.target.value)}
                    style={{ width: 80, textAlign: "right", color: difiere ? "#b91c1c" : undefined,
                      fontWeight: difiere ? 700 : undefined }} />
                </td>
                <td className="numeric">
                  <input type="number" min="0" step="0.01" value={l.precioUnitario}
                    onChange={(e) => escribir(l.itemId, "precioUnitario", e.target.value)}
                    style={{ width: 100, textAlign: "right" }} />
                </td>
                <td className="numeric">
                  {formatMoney((Number(l.cantidad) || 0) * (Number(l.precioUnitario) || 0))}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <div style={{ display: "flex", gap: 10, marginTop: 12, flexWrap: "wrap", alignItems: "center" }}>
        <strong style={{ marginRight: "auto" }}>{ficha ? "Subtotal de los insumos" : "Total"}: {formatMoney(total)}</strong>
        <button type="button" className="pill" onClick={asociar} disabled={!puedeAsociar || guardando}
          style={{ background: "#16a34a", borderColor: "#15803d" }}>
          {guardando ? "Asociando…" : "Asociar factura y subir el stock"}
        </button>
      </div>
      <div style={{ marginTop: 6, fontSize: ".82rem", color: "#6b7280" }}>
        Si una cantidad no coincide con el remito, no se asocia: el sistema avisa en qué línea.
      </div>
    </div>
  );
}

/* ===== Pantalla ===== */
export default function IngresosDeposito() {
  const [rows, setRows] = useState([]);
  const [estado, setEstado] = useState("cargado");
  const [cargando, setCargando] = useState(false);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [nuevo, setNuevo] = useState(false);
  const [detalle, setDetalle] = useState(null);

  const cargar = useCallback(async () => {
    setCargando(true);
    try {
      const { data } = await api.get("/deposito/ingresos", { params: { estado: estado || undefined } });
      setRows(data?.rows ?? []);
      setErr("");
    } catch (e) {
      setErr(errorDe(e));
    } finally { setCargando(false); }
  }, [estado]);

  useEffect(() => { cargar(); }, [cargar]);

  const abrir = async (id) => {
    if (detalle?.id === id) { setDetalle(null); return; }
    setErr("");
    try {
      const { data } = await api.get(`/deposito/ingresos/${id}`);
      setDetalle(data);
    } catch (e) { setErr(errorDe(e)); }
  };

  const listo = (texto) => { setMsg(texto); setNuevo(false); setDetalle(null); cargar(); };

  return (
    <div>
      <div className="dep-topbar">
        <h2 className="deposito-title">Ingreso de mercadería</h2>
        <div className="deposito-header-actions">
          {/* "Conciliar", no "facturar": acá no se emite nada, se toman los
              datos de la factura del proveedor y se comparan con el remito. */}
          {[["cargado", "Sin conciliar"], ["facturado", "Conciliados"], ["", "Todos"]].map(([k, l]) => (
            <button key={k || "todos"} type="button"
              className={`pill${estado === k ? "" : " pill--ghost"}`}
              onClick={() => { setEstado(k); setDetalle(null); }}>{l}</button>
          ))}
          <button type="button" className="pill pill--ghost" onClick={cargar} disabled={cargando}>
            {cargando ? "Actualizando…" : "Actualizar"}
          </button>
          <button type="button" className="pill" onClick={() => { setNuevo((v) => !v); setDetalle(null); setMsg(""); }}>
            {nuevo ? "Cerrar" : "Cargar remito"}
          </button>
        </div>
      </div>

      <p className="deposito-footnote">
        El depósito controla lo que llegó y carga el remito. El stock sube recién cuando
        compras asocia la factura y las cantidades coinciden. Hasta entonces la mercadería
        está en el estante pero no en el sistema.
      </p>

      {err && <div className="state error deposito-state">{err}</div>}
      {msg && <div className="state deposito-state">{msg}</div>}

      {nuevo && <FormRemito onListo={listo} onCancelar={() => setNuevo(false)} />}

      {/* El panel del remito abierto va acá y no dentro de la tabla: la tabla
          scrollea a lo ancho, y en el celular el panel se iba con ella — se
          tipeaban cantidades sin ver a qué insumo correspondían. */}
      {detalle && (detalle.estado === "cargado"
        ? <PanelFactura key={detalle.id} detalle={detalle} onListo={listo}
            otros={rows.filter((r) => r.id !== detalle.id && r.estado === "cargado"
              && r.proveedor.toUpperCase() === detalle.proveedor.toUpperCase())} />
        : (
          <div className="deposito-items-panel">
            <div className="deposito-items-title">
              Factura {detalle.factura_numero} · el stock ya subió
            </div>
            <p className="deposito-footnote" style={{ marginTop: 0 }}>
              Remito {detalle.numero} de {detalle.proveedor}.
              {detalle.observaciones ? ` Observaciones: ${detalle.observaciones}` : ""}
            </p>
            {detalle.factura && (
              <p className="deposito-footnote" style={{ marginTop: 0 }}>
                {[
                  ...detalle.factura.alicuotas.map((a) => `Neto ${String(a.alicuota).replace(".", ",")}%: ${formatMoney(a.neto)} + IVA ${formatMoney(a.iva)}`),
                  detalle.factura.no_gravado ? `No gravado: ${formatMoney(detalle.factura.no_gravado)}` : null,
                  detalle.factura.exento ? `Exento: ${formatMoney(detalle.factura.exento)}` : null,
                  detalle.factura.impuestos_internos ? `Imp. internos: ${formatMoney(detalle.factura.impuestos_internos)}` : null,
                  ...detalle.factura.percepciones.map((x) => `Percepción ${x.tipo}${x.jurisdiccion ? ` ${x.jurisdiccion}` : ""}: ${formatMoney(x.importe)}`),
                ].filter(Boolean).join(" · ")}
                {" · "}<strong>Total {formatMoney(detalle.factura.total)}</strong>
              </p>
            )}
            <table className="deposito-items-table">
              <thead>
                <tr>
                  <th scope="col">Código</th>
                  <th scope="col">Insumo</th>
                  <th scope="col" className="numeric">Cantidad</th>
                  <th scope="col" className="numeric">Precio unitario</th>
                  <th scope="col" className="numeric">Subtotal</th>
                </tr>
              </thead>
              <tbody>
                {detalle.items.map((it) => (
                  <tr key={it.id}>
                    <td>{it.codigo ? <span className="deposito-code">{it.codigo}</span> : "—"}</td>
                    <td>{it.nombre}</td>
                    <td className="numeric">{formatNumber(it.cantidad)}</td>
                    <td className="numeric">{it.precioUnitario == null ? "—" : formatMoney(it.precioUnitario)}</td>
                    <td className="numeric">
                      {it.precioUnitario == null ? "—" : formatMoney(it.cantidad * it.precioUnitario)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}

      <div className="deposito-table-wrapper">
        <table className="deposito-table" aria-label="Remitos de proveedores">
          <thead>
            <tr>
              <th scope="col">Proveedor</th>
              <th scope="col">Remito</th>
              <th scope="col">Fecha</th>
              <th scope="col" className="deposito-th--numeric">Insumos</th>
              <th scope="col" className="deposito-th--numeric">Unidades</th>
              <th scope="col">Factura</th>
              <th scope="col" style={{ width: 160 }}></th>
            </tr>
          </thead>
          <tbody>
            {!rows.length && !cargando && (
              <tr><td colSpan={7} className="deposito-empty">
                {estado === "cargado" ? "No hay remitos esperando factura." : "No hay remitos cargados."}
              </td></tr>
            )}
            {rows.map((r) => {
              const puestoEnPantalla = detalle?.id === r.id;
              return (
                <tr key={r.id} className={`deposito-row${puestoEnPantalla ? " deposito-row--expanded" : ""}`}>
                  <td>{r.proveedor}</td>
                  <td>
                    <span className="deposito-code">{r.numero}</span>
                    {r.orden && <div style={{ fontSize: ".75rem", color: "#475569" }}>{r.orden}</div>}
                  </td>
                  {/* La fecha se guardó como texto YYYY-MM-DD: se muestra tal cual,
                      sin pasar por Date, que la correría por zona horaria. */}
                  <td>{r.fecha}</td>
                  <td className="deposito-td--numeric">{formatNumber(r.lineas)}</td>
                  <td className="deposito-td--numeric">{formatNumber(r.unidades)}</td>
                  <td>
                    {r.facturaNumero
                      ? <span style={{ color: "#166534", fontWeight: 600 }}>{r.facturaNumero}</span>
                      : <span style={{ color: "#b45309" }}>sin factura</span>}
                  </td>
                  <td>
                    <div className="deposito-header-actions" style={{ justifyContent: "flex-end" }}>
                      <button type="button" className={puestoEnPantalla ? "pill pill--ghost" : "pill"}
                        onClick={() => abrir(r.id)}>
                        {puestoEnPantalla ? "Cerrar" : r.estado === "cargado" ? "Conciliar" : "Ver"}
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}