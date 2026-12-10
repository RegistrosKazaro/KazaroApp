// client/src/components/CuentaProveedor.jsx
//
// Cuenta corriente con un proveedor (parte 3c): facturas y notas de débito
// suman lo que le debemos, las notas de crédito lo bajan. Las notas se cargan
// con los mismos controles fiscales que la factura.
import { useCallback, useEffect, useState } from "react";
import { api } from "../api/client";
import { formatMoney } from "../utils/format";
import DatosComprobante from "./DatosComprobante";
import { cent, comprobanteParaEnviar, comprobanteVacio, sumaComprobante } from "../utils/comprobanteCompra";

const hoy = () => new Date().toISOString().slice(0, 10);
const errorDe = (e) => e?.response?.data?.error || e?.message || "No se pudo completar la operación";

export default function CuentaProveedor({ ficha, onVolver }) {
  const [cuenta, setCuenta] = useState(null);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [nota, setNota] = useState(null);   // null = sin formulario abierto
  const [comp, setComp] = useState(() => comprobanteVacio(ficha));
  const [guardando, setGuardando] = useState(false);

  const cargar = useCallback(async () => {
    try {
      const { data } = await api.get(`/deposito/proveedores/${ficha.id}/cuenta`);
      setCuenta(data);
    } catch (e) { setErr(errorDe(e)); }
  }, [ficha.id]);

  useEffect(() => { cargar(); }, [cargar]);

  const abrirNota = () => {
    setErr(""); setMsg("");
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
      setMsg(`${nota.tipo === "NC" ? "Nota de crédito" : "Nota de débito"} ${data.numero} cargada.`);
      setNota(null);
      await cargar();
    } catch (e) { setErr(errorDe(e)); } finally { setGuardando(false); }
  };

  const saldo = cuenta?.saldo ?? 0;

  return (
    <div>
      <div className="dep-topbar">
        <h2 className="deposito-title">Cuenta corriente: {ficha.razonSocial}</h2>
        <div className="deposito-header-actions">
          <button type="button" className="pill pill--ghost" onClick={onVolver}>Volver</button>
          {!nota && <button type="button" className="pill" onClick={abrirNota}>Cargar nota de crédito / débito</button>}
        </div>
      </div>
      <p className="deposito-footnote">
        CUIT {ficha.cuit} · {ficha.condicionNombre}. Las facturas entran desde Ingresos al conciliar el remito.
        Los pagos se van a sumar en la próxima parte: por ahora el saldo es lo facturado menos las notas de crédito.
      </p>
      {err && <div className="state error deposito-state">{err}</div>}
      {msg && <div className="state deposito-state">{msg}</div>}

      {nota && (
        <div className="deposito-items-panel">
          <div className="deposito-items-title">Cargar nota del proveedor</div>
          <div className="dev-confirmar" style={{ marginBottom: 8 }}>
            <label className="deposito-field" style={{ flex: "0 1 190px" }}>
              <span>Tipo</span>
              <select className="deposito-search" value={nota.tipo} disabled={guardando} style={{ maxWidth: "none", width: "100%" }}
                onChange={(e) => setNota((n) => ({ ...n, tipo: e.target.value }))}>
                <option value="NC">Nota de crédito (baja la deuda)</option>
                <option value="ND">Nota de débito (sube la deuda)</option>
              </select>
            </label>
            <label className="deposito-field" style={{ flex: "0 1 150px" }}>
              <span>Fecha</span>
              <input className="deposito-search" type="date" value={nota.fecha} disabled={guardando} style={{ maxWidth: "none", width: "100%" }}
                onChange={(e) => setNota((n) => ({ ...n, fecha: e.target.value }))} />
            </label>
            <label className="deposito-field" style={{ flex: "1 1 260px" }}>
              <span>Motivo</span>
              <input className="deposito-search" value={nota.observaciones} disabled={guardando} placeholder="devolución, diferencia de precio, bonificación…"
                style={{ maxWidth: "none", width: "100%" }} onChange={(e) => setNota((n) => ({ ...n, observaciones: e.target.value }))} />
            </label>
          </div>
          <DatosComprobante ficha={ficha} comp={comp} setComp={setComp} disabled={guardando} />
          <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
            <button type="button" className="pill pill--ghost" onClick={() => setNota(null)} disabled={guardando}>Cancelar</button>
            <button type="button" className="pill" onClick={guardar} disabled={!puedeGuardar || guardando}>
              {guardando ? "Guardando…" : "Guardar nota"}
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
                <th scope="col" className="deposito-th--numeric">Saldo</th>
              </tr>
            </thead>
            <tbody>
              {cuenta.movimientos.map((m) => (
                <tr key={m.id}>
                  <td>{m.fecha}</td>
                  <td>{m.tipoNombre} <span className="deposito-code">{m.numero}</span></td>
                  <td>{m.remitos ? `Remito ${m.remitos}` : m.observaciones || "—"}</td>
                  {/* shortcut: sin pagos (3d) no se sabe qué está saldado; marcar "vencida" mentiría. */}
                  <td>{m.vencimiento ?? "—"}</td>
                  <td className="deposito-td--numeric">{m.debe ? formatMoney(m.debe) : ""}</td>
                  <td className="deposito-td--numeric">{m.haber ? formatMoney(m.haber) : ""}</td>
                  <td className="deposito-td--numeric">{formatMoney(m.saldo)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
