// client/src/components/CuentaProveedor.jsx
//
// Cuenta corriente con un proveedor (parte 3c): facturas y notas de débito
// suman lo que le debemos, las notas de crédito lo bajan. Las notas se cargan
// con los mismos controles fiscales que la factura. Los pagos (parte 3d) bajan
// la deuda y se imputan a las facturas que se elijan.
import { useCallback, useEffect, useState } from "react";
import { api } from "../api/client";
import { formatMoney } from "../utils/format";
import DatosComprobante from "./DatosComprobante";
import { cent, comprobanteParaEnviar, comprobanteVacio, sumaComprobante } from "../utils/comprobanteCompra";

// Día de Córdoba: con toISOString, después de las 21 hs la fecha salía de mañana.
const hoy = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Argentina/Cordoba" });
const TIPO_NOTA = {
  FC: { nombre: "Factura", opcion: "Factura sin remito (servicio, flete…)", campo: "Concepto", ejemplo: "flete, servicio de mantenimiento, reparación…" },
  NC: { nombre: "Nota de crédito", opcion: "Nota de crédito (baja la deuda)", campo: "Motivo", ejemplo: "devolución, diferencia de precio, bonificación…" },
  ND: { nombre: "Nota de débito", opcion: "Nota de débito (sube la deuda)", campo: "Motivo", ejemplo: "diferencia de precio, intereses…" },
};
const MEDIOS = { transferencia: "Transferencia", cheque: "Cheque", echeq: "E-cheq", efectivo: "Efectivo" };
const medioVacio = () => ({ medio: "transferencia", importe: "", banco: "", numero: "", fechaCobro: "" });
const errorDe = (e) => e?.response?.data?.error || e?.message || "No se pudo completar la operación";

export default function CuentaProveedor({ ficha, onVolver }) {
  const [cuenta, setCuenta] = useState(null);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [nota, setNota] = useState(null);   // null = sin formulario abierto
  const [comp, setComp] = useState(() => comprobanteVacio(ficha));
  const [guardando, setGuardando] = useState(false);
  const [pago, setPago] = useState(null);   // null = sin formulario de pago abierto

  const cargar = useCallback(async () => {
    try {
      const { data } = await api.get(`/deposito/proveedores/${ficha.id}/cuenta`);
      setCuenta(data);
    } catch (e) { setErr(errorDe(e)); }
  }, [ficha.id]);

  useEffect(() => { cargar(); }, [cargar]);

  const abrirNota = () => {
    setErr(""); setMsg(""); setPago(null);
    setNota({ tipo: "NC", fecha: hoy(), observaciones: "" });
    setComp(comprobanteVacio(ficha));
  };

  const cierra = comp.puntoVenta && comp.numero && cent(comp.total) > 0 && sumaComprobante(comp) === cent(comp.total);
  const puedeGuardar = nota && cierra && nota.fecha && nota.observaciones.trim();

  const guardar = async () => {
    setGuardando(true); setErr("");
    try {
      const { data } = await api.post(`/deposito/proveedores/${ficha.id}/notas`, {
        ...nota, observaciones: nota.observaciones.trim(), comprobante: comprobanteParaEnviar(comp),
      });
      setMsg(`${TIPO_NOTA[nota.tipo].nombre} ${data.numero} cargada.`);
      setNota(null);
      await cargar();
    } catch (e) { setErr(errorDe(e)); } finally { setGuardando(false); }
  };

  const saldo = cuenta?.saldo ?? 0;
  // Facturas y ND con algo por pagar, de la más vieja a la más nueva.
  const impagas = (cuenta?.movimientos ?? []).filter((m) => m.pendiente > 0);

  const abrirPago = () => {
    setErr(""); setMsg(""); setNota(null);
    setPago({ fecha: hoy(), observaciones: "", medios: [medioVacio()], imputar: {} });
  };
  const totalPago = pago ? pago.medios.reduce((t, m) => t + cent(m.importe), 0) : 0;
  const totalImputado = pago ? Object.values(pago.imputar).reduce((t, v) => t + cent(v), 0) : 0;
  const setMedio = (i, campo, valor) => setPago((p) => ({ ...p, medios: p.medios.map((m, j) => (j === i ? { ...m, [campo]: valor } : m)) }));
  // Reparte el total del pago entre las impagas, de la más vieja a la más nueva.
  const repartir = () => setPago((p) => {
    let resta = p.medios.reduce((t, m) => t + cent(m.importe), 0);
    const imputar = {};
    for (const f of impagas) {
      const va = Math.min(resta, cent(f.pendiente));
      if (va > 0) { imputar[f.id] = String(va / 100); resta -= va; }
    }
    return { ...p, imputar };
  });
  const puedePagar = pago && pago.fecha && totalPago > 0 && totalImputado <= totalPago;

  const guardarPago = async () => {
    setGuardando(true); setErr("");
    try {
      const { data } = await api.post(`/deposito/proveedores/${ficha.id}/pagos`, {
        fecha: pago.fecha, observaciones: pago.observaciones.trim(), medios: pago.medios,
        imputaciones: Object.entries(pago.imputar).filter(([, v]) => cent(v) > 0).map(([facturaId, importe]) => ({ facturaId: Number(facturaId), importe })),
      });
      setMsg(`Pago ${data.numero} por ${formatMoney(data.total)} registrado.`);
      setPago(null);
      await cargar();
    } catch (e) { setErr(errorDe(e)); } finally { setGuardando(false); }
  };

  // La pestaña se abre antes de pedir el PDF: si se abre después, el navegador la bloquea.
  const imprimir = async (m) => {
    setErr("");
    const ventana = window.open("", "_blank");
    try {
      const { data } = await api.get(`/deposito/proveedores/${ficha.id}/pagos/${m.id}/pdf`, { responseType: "blob" });
      const url = URL.createObjectURL(new Blob([data], { type: "application/pdf" }));
      if (ventana) ventana.location.href = url; else window.open(url, "_blank");
    } catch (e) {
      ventana?.close();
      setErr(errorDe(e));
    }
  };

  const anular = async (m) => {
    const motivo = window.prompt(`¿Por qué se anula el pago ${m.numero}? La deuda vuelve a quedar como antes del pago.`);
    if (motivo == null) return;
    setErr(""); setMsg("");
    try {
      await api.post(`/deposito/proveedores/${ficha.id}/pagos/${m.id}/anular`, { motivo });
      setMsg(`Pago ${m.numero} anulado.`);
      await cargar();
    } catch (e) { setErr(errorDe(e)); }
  };

  return (
    <div>
      <div className="dep-topbar">
        <h2 className="deposito-title">Cuenta corriente: {ficha.razonSocial}</h2>
        <div className="deposito-header-actions">
          <button type="button" className="pill pill--ghost" onClick={onVolver}>Volver</button>
          {!nota && !pago && <button type="button" className="pill pill--ghost" onClick={abrirNota}>Cargar factura sin remito / nota</button>}
          {!nota && !pago && <button type="button" className="pill" onClick={abrirPago}>Registrar pago</button>}
        </div>
      </div>
      <p className="deposito-footnote">
        CUIT {ficha.cuit} · {ficha.condicionNombre}. Las facturas de mercadería entran desde Ingresos al conciliar el remito;
        las de servicios o flete, y las notas, se cargan acá.
        El saldo es lo facturado menos las notas de crédito y los pagos.
      </p>
      {err && <div className="state error deposito-state">{err}</div>}
      {msg && <div className="state deposito-state">{msg}</div>}

      {nota && (
        <div className="deposito-items-panel">
          <div className="deposito-items-title">Cargar comprobante del proveedor</div>
          <div className="dev-confirmar" style={{ marginBottom: 8 }}>
            <label className="deposito-field" style={{ flex: "0 1 190px" }}>
              <span>Tipo</span>
              <select className="deposito-search" value={nota.tipo} disabled={guardando} style={{ maxWidth: "none", width: "100%" }}
                onChange={(e) => setNota((n) => ({ ...n, tipo: e.target.value }))}>
                {Object.entries(TIPO_NOTA).map(([t, x]) => <option key={t} value={t}>{x.opcion}</option>)}
              </select>
            </label>
            <label className="deposito-field" style={{ flex: "0 1 150px" }}>
              <span>Fecha</span>
              <input className="deposito-search" type="date" value={nota.fecha} disabled={guardando} style={{ maxWidth: "none", width: "100%" }}
                onChange={(e) => setNota((n) => ({ ...n, fecha: e.target.value }))} />
            </label>
            <label className="deposito-field" style={{ flex: "1 1 260px" }}>
              <span>{TIPO_NOTA[nota.tipo].campo}</span>
              <input className="deposito-search" value={nota.observaciones} disabled={guardando} placeholder={TIPO_NOTA[nota.tipo].ejemplo}
                style={{ maxWidth: "none", width: "100%" }} onChange={(e) => setNota((n) => ({ ...n, observaciones: e.target.value }))} />
            </label>
          </div>
          {nota.tipo === "FC" && (
            <p className="deposito-footnote" style={{ marginTop: 0 }}>
              Para servicios, flete, reparaciones: no mueve stock. Si es mercadería, cargala desde Ingresos con su remito.
            </p>
          )}
          <DatosComprobante ficha={ficha} comp={comp} setComp={setComp} disabled={guardando} />
          <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
            <button type="button" className="pill pill--ghost" onClick={() => setNota(null)} disabled={guardando}>Cancelar</button>
            <button type="button" className="pill" onClick={guardar} disabled={!puedeGuardar || guardando}>
              {guardando ? "Guardando…" : `Guardar ${nota.tipo === "FC" ? "factura" : "nota"}`}
            </button>
          </div>
        </div>
      )}

      {pago && (
        <div className="deposito-items-panel">
          <div className="deposito-items-title">Registrar pago</div>
          <div className="dev-confirmar" style={{ marginBottom: 8 }}>
            <label className="deposito-field" style={{ flex: "0 1 150px" }}>
              <span>Fecha del pago</span>
              <input className="deposito-search" type="date" value={pago.fecha} disabled={guardando} style={{ maxWidth: "none", width: "100%" }}
                onChange={(e) => setPago((p) => ({ ...p, fecha: e.target.value }))} />
            </label>
            <label className="deposito-field" style={{ flex: "1 1 260px" }}>
              <span>Observaciones (opcional)</span>
              <input className="deposito-search" value={pago.observaciones} disabled={guardando} style={{ maxWidth: "none", width: "100%" }}
                onChange={(e) => setPago((p) => ({ ...p, observaciones: e.target.value }))} />
            </label>
          </div>

          {pago.medios.map((m, i) => (
            <div className="dev-confirmar" key={i} style={{ marginBottom: 8 }}>
              <label className="deposito-field" style={{ flex: "0 1 150px" }}>
                <span>Medio {pago.medios.length > 1 ? i + 1 : ""}</span>
                <select className="deposito-search" value={m.medio} disabled={guardando} style={{ maxWidth: "none", width: "100%" }}
                  onChange={(e) => setMedio(i, "medio", e.target.value)}>
                  {Object.entries(MEDIOS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                </select>
              </label>
              <label className="deposito-field" style={{ flex: "0 1 140px" }}>
                <span>Importe</span>
                <input className="deposito-search" type="number" min="0" step="0.01" inputMode="decimal" value={m.importe} disabled={guardando}
                  style={{ maxWidth: "none", width: "100%" }} onChange={(e) => setMedio(i, "importe", e.target.value)} />
              </label>
              {m.medio !== "efectivo" && (
                <>
                  <label className="deposito-field" style={{ flex: "1 1 140px" }}>
                    <span>Banco{m.medio === "transferencia" ? " (opcional)" : ""}</span>
                    <input className="deposito-search" value={m.banco} disabled={guardando} style={{ maxWidth: "none", width: "100%" }}
                      onChange={(e) => setMedio(i, "banco", e.target.value)} />
                  </label>
                  <label className="deposito-field" style={{ flex: "1 1 140px" }}>
                    <span>{m.medio === "transferencia" ? "N° de operación" : "N° de cheque"}</span>
                    <input className="deposito-search" value={m.numero} disabled={guardando} style={{ maxWidth: "none", width: "100%" }}
                      onChange={(e) => setMedio(i, "numero", e.target.value)} />
                  </label>
                </>
              )}
              {(m.medio === "cheque" || m.medio === "echeq") && (
                <label className="deposito-field" style={{ flex: "0 1 150px" }}>
                  <span>Fecha de cobro</span>
                  <input className="deposito-search" type="date" value={m.fechaCobro} disabled={guardando} style={{ maxWidth: "none", width: "100%" }}
                    onChange={(e) => setMedio(i, "fechaCobro", e.target.value)} />
                </label>
              )}
              {pago.medios.length > 1 && (
                <button type="button" className="pill pill--ghost" disabled={guardando} aria-label={`Quitar medio ${i + 1}`}
                  onClick={() => setPago((p) => ({ ...p, medios: p.medios.filter((_, j) => j !== i) }))}>Quitar</button>
              )}
            </div>
          ))}
          <button type="button" className="pill pill--ghost" disabled={guardando} style={{ marginBottom: 12 }}
            onClick={() => setPago((p) => ({ ...p, medios: [...p.medios, medioVacio()] }))}>+ Otro medio de pago</button>

          <div className="deposito-items-title" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <span>¿Qué paga?</span>
            {impagas.length > 0 && <button type="button" className="pill pill--ghost" disabled={guardando || !totalPago} onClick={repartir}>Repartir desde la más vieja</button>}
          </div>
          {impagas.length === 0 ? (
            <div className="deposito-footnote">No hay facturas impagas: el pago queda a cuenta.</div>
          ) : (
            <table className="deposito-table" aria-label="Comprobantes a pagar">
              <thead><tr><th scope="col">Comprobante</th><th scope="col">Vence</th>
                <th scope="col" className="deposito-th--numeric">Falta pagar</th><th scope="col" className="deposito-th--numeric">Este pago</th></tr></thead>
              <tbody>
                {impagas.map((f) => (
                  <tr key={f.id}>
                    <td>{f.tipoNombre} <span className="deposito-code">{f.numero}</span></td>
                    <td>{f.vencimiento ?? "—"}{f.vencido && <span style={{ color: "#b91c1c", fontWeight: 700 }}> · vencida</span>}</td>
                    <td className="deposito-td--numeric">{formatMoney(f.pendiente)}</td>
                    <td className="deposito-td--numeric">
                      <input className="deposito-search" type="number" min="0" step="0.01" inputMode="decimal" disabled={guardando}
                        aria-label={`Importe a ${f.numero}`} style={{ maxWidth: 130 }} value={pago.imputar[f.id] ?? ""}
                        onChange={(e) => setPago((p) => ({ ...p, imputar: { ...p.imputar, [f.id]: e.target.value } }))} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div style={{ margin: "10px 0", fontWeight: 600, color: totalImputado > totalPago ? "#b91c1c" : "#334155" }}>
            Total del pago {formatMoney(totalPago / 100)} · aplicado a comprobantes {formatMoney(totalImputado / 100)}
            {totalImputado > totalPago ? " — supera el pago" : totalPago > totalImputado ? ` · a cuenta ${formatMoney((totalPago - totalImputado) / 100)}` : ""}
          </div>
          <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
            <button type="button" className="pill pill--ghost" onClick={() => setPago(null)} disabled={guardando}>Cancelar</button>
            <button type="button" className="pill" onClick={guardarPago} disabled={!puedePagar || guardando}>
              {guardando ? "Guardando…" : "Guardar pago"}
            </button>
          </div>
        </div>
      )}

      <div style={{ margin: "12px 0", fontSize: "1.05rem", fontWeight: 700, color: saldo > 0 ? "#b45309" : "#166534" }}>
        {saldo > 0 ? `Le debemos ${formatMoney(saldo)}` : saldo < 0 ? `Saldo a nuestro favor ${formatMoney(-saldo)}` : "Sin saldo"}
      </div>

      {!cuenta ? null : cuenta.movimientos.length === 0 ? (
        <div className="deposito-footnote">Todavía no hay comprobantes de este proveedor.</div>
      ) : (
        <div className="deposito-table-wrapper">
          <table className="deposito-table" aria-label="Cuenta corriente">
            <thead>
              <tr>
                <th scope="col">Fecha</th><th scope="col">Comprobante</th><th scope="col">Detalle</th><th scope="col">Vence</th>
                <th scope="col" className="deposito-th--numeric">Debe</th><th scope="col" className="deposito-th--numeric">Haber</th>
                <th scope="col" className="deposito-th--numeric">Saldo</th><th scope="col" aria-label="Acciones" />
              </tr>
            </thead>
            <tbody>
              {cuenta.movimientos.map((m) => (
                <tr key={`${m.tipo}-${m.id}`}>
                  <td>{m.fecha}</td>
                  <td>{m.tipoNombre} <span className="deposito-code">{m.numero}</span></td>
                  <td>
                    {m.tipo === "OP"
                      ? [m.medios, m.aplicado && `paga ${m.aplicado}`, m.observaciones].filter(Boolean).join(" · ")
                      : m.remitos ? `Remito ${m.remitos}` : m.observaciones || "—"}
                  </td>
                  <td>
                    {m.vencimiento ?? "—"}
                    {m.vencido && <span style={{ color: "#b91c1c", fontWeight: 700 }}> · vencida</span>}
                    {m.pendiente === 0 && <span style={{ color: "#166534", fontWeight: 600 }}> · pagada</span>}
                    {m.pendiente > 0 && m.pendiente < m.debe && <span style={{ color: "#b45309" }}> · faltan {formatMoney(m.pendiente)}</span>}
                  </td>
                  <td className="deposito-td--numeric">{m.debe ? formatMoney(m.debe) : ""}</td>
                  <td className="deposito-td--numeric">{m.haber ? formatMoney(m.haber) : ""}</td>
                  <td className="deposito-td--numeric">{formatMoney(m.saldo)}</td>
                  <td style={{ whiteSpace: "nowrap" }}>
                    {m.tipo === "OP" && <button type="button" className="pill pill--ghost" onClick={() => imprimir(m)}>Imprimir</button>}{" "}
                    {m.tipo === "OP" && <button type="button" className="pill pill--ghost" onClick={() => anular(m)}>Anular</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
