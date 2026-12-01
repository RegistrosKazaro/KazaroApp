// client/src/components/MovimientosDeposito.jsx
//
// Movimientos entre depósitos: lo que salió del Depósito Central hacia cada
// servicio (salidas) y lo que volvió (devoluciones). Cada servicio es un
// depósito en Flexxus. Rediseñado el 27/11/2026 para que se lea de un vistazo:
// el tipo con color y texto, el servicio en primer plano, el pedido con su
// número y el detalle detrás de un botón.
import { useCallback, useEffect, useState } from "react";
import { api } from "../api/client";
import { formatNumber } from "../utils/format";
import { formatoFechaHoraAr } from "../utils/fechas";
import "../styles/admin-panel.css";
import "../styles/deposito.css";

const HOY = () => new Date().toISOString().slice(0, 10);
const HACE_UN_MES = () => {
  const d = new Date();
  d.setMonth(d.getMonth() - 1);
  return d.toISOString().slice(0, 10);
};
const pad7 = (n) => String(n ?? "").padStart(7, "0");

const TIPOS = [
  { valor: "", texto: "Todos" },
  { valor: "salida", texto: "Salidas a servicios" },
  { valor: "entrada", texto: "Devoluciones al central" },
];

/** El lado del servicio: el destino de una salida, el origen de una devolución. */
const ladoServicio = (r) => (r.tipo === "salida" ? r.destino : r.origen);

/** Si el movimiento ya está en Flexxus. Los anteriores a la fecha de corte no se controlan. */
function Carga({ fila, ocupado, onMarcar }) {
  if (!fila.carga) return <span className="mov-insumos">—</span>;
  const numero = `#${pad7(fila.pedidoId)}`;
  if (fila.carga === "si") {
    return (
      <>
        <span className="mov-badge mov-badge--entrada">✓ Cargado</span>{" "}
        <button type="button" className="mov-detalle-btn" disabled={ocupado}
                aria-label={`Desmarcar ${numero}`} onClick={() => onMarcar(fila, false)}>
          Desmarcar
        </button>
      </>
    );
  }
  return (
    <>
      {fila.carga === "cambio" && (
        <div className="deposito-badge deposito-badge--warning">Cambió después de cargarlo: corregilo en Flexxus</div>
      )}
      <button type="button" className="pill pill--ghost" disabled={ocupado}
              aria-label={`Marcar ${numero} como cargado`} onClick={() => onMarcar(fila, true)}>
        {fila.carga === "cambio" ? "Ya lo corregí" : "Marcar cargado"}
      </button>
    </>
  );
}

export default function MovimientosDeposito() {
  const [filtros, setFiltros] = useState({
    tipo: "", desde: HACE_UN_MES(), hasta: HOY(), deposito: "", q: "", carga: "",
  });
  const [rows, setRows] = useState([]);
  const [resumen, setResumen] = useState({ total: 0, porTipo: null, controlaCarga: false, faltanCargar: 0 });
  const [depositos, setDepositos] = useState([]);
  const [abierto, setAbierto] = useState(null);     // clave de la fila abierta
  const [detalle, setDetalle] = useState(null);
  const [cargando, setCargando] = useState(false);
  const [err, setErr] = useState("");
  const [marcando, setMarcando] = useState(null);   // clave que se está guardando

  const cargar = useCallback(async () => {
    setCargando(true);
    try {
      const { data } = await api.get("/deposito/movimientos", {
        params: {
          tipo: filtros.tipo || undefined,
          desde: filtros.desde || undefined,
          hasta: filtros.hasta || undefined,
          deposito: filtros.deposito || undefined,
          q: filtros.q || undefined,
          carga: filtros.carga || undefined,
          limit: 200,
        },
      });
      setRows(data?.rows ?? []);
      setResumen({
        total: data?.total ?? 0, porTipo: data?.porTipo ?? null,
        controlaCarga: !!data?.controlaCarga, faltanCargar: data?.faltanCargar ?? 0,
      });
      setErr("");
    } catch (e) {
      setErr(e?.response?.data?.error || e.message);
    } finally { setCargando(false); }
  }, [filtros]);

  useEffect(() => { cargar(); }, [cargar]);

  useEffect(() => {
    api.get("/deposito/movimientos/depositos")
      .then(({ data }) => setDepositos(data?.depositos ?? []))
      .catch(() => {});
  }, []);

  const abrir = async (fila) => {
    if (abierto === fila.clave) { setAbierto(null); setDetalle(null); return; }
    setAbierto(fila.clave);
    setDetalle(null);
    try {
      const { data } = await api.get(`/deposito/movimientos/${fila.clave}`);
      setDetalle(data);
    } catch (e) {
      setErr(e?.response?.data?.error || e.message);
    }
  };

  const marcar = async (fila, cargado) => {
    setMarcando(fila.clave);
    try {
      await api.put(`/deposito/movimientos/${fila.clave}/cargado`, { cargado });
      await cargar();
    } catch (e) {
      setErr(e?.response?.data?.error || e.message);
    } finally { setMarcando(null); }
  };

  const cambiar = (campo) => (e) =>
    setFiltros((f) => ({ ...f, [campo]: e.target.value }));

  // Columnas que sólo se muestran si alguna fila tiene el dato: hoy Flexxus no
  // está conectado y el número de comprobante viene vacío en todas.
  const hayNumero = rows.some((r) => r.numeroMovimiento);
  const hayResponsable = rows.some((r) => r.responsable);
  const hayCarga = resumen.controlaCarga;
  const columnas = 5 + (hayNumero ? 1 : 0) + (hayResponsable ? 1 : 0) + (hayCarga ? 1 : 0);

  const salidas = resumen.porTipo?.salida;
  const entradas = resumen.porTipo?.entrada;

  return (
    <section className="admin-panel deposito-page mov">
      <div className="dep-topbar">
        <h2 className="deposito-title">Movimientos entre depósitos</h2>
        <button type="button" className="pill pill--ghost" onClick={cargar} disabled={cargando}>
          {cargando ? "Actualizando…" : "Actualizar"}
        </button>
      </div>

      <p className="mov-intro">
        Lo que salió del <strong>Depósito Central</strong> hacia cada servicio y lo que volvió.
        Cada servicio es un depósito en Flexxus: usá esta lista para cargar o controlar esos
        movimientos allá.
      </p>

      {/* Totales: salidas y devoluciones por separado */}
      <div className="mov-totales">
        <div className="mov-total mov-total--salida">
          <span className="mov-total-titulo"><span aria-hidden="true">→ </span>Salidas a servicios</span>
          <span className="mov-total-num">{formatNumber(salidas?.unidades ?? 0)} <small>unidades</small></span>
          <span className="mov-total-sub">{formatNumber(salidas?.movimientos ?? 0)} movimientos</span>
        </div>
        <div className="mov-total mov-total--entrada">
          <span className="mov-total-titulo"><span aria-hidden="true">← </span>Devoluciones al central</span>
          <span className="mov-total-num">{formatNumber(entradas?.unidades ?? 0)} <small>unidades</small></span>
          <span className="mov-total-sub">{formatNumber(entradas?.movimientos ?? 0)} movimientos</span>
        </div>
      </div>

      {/* Filtros */}
      <div className="mov-filtros">
        <div className="mov-tipos" role="group" aria-label="Tipo de movimiento">
          {TIPOS.map((t) => (
            <button key={t.valor || "todos"} type="button"
                    className={`mov-tipo-btn${filtros.tipo === t.valor ? " is-activo" : ""}`}
                    aria-pressed={filtros.tipo === t.valor}
                    onClick={() => setFiltros((f) => ({ ...f, tipo: t.valor }))}>
              {t.texto}
            </button>
          ))}
        </div>
        {hayCarga && (
          <div className="mov-tipos" role="group" aria-label="Carga en Flexxus">
            {[["", "Cargados y sin cargar"], ["pendientes", `Falta cargar en Flexxus (${formatNumber(resumen.faltanCargar)})`]].map(([valor, texto]) => (
              <button key={valor || "todos"} type="button"
                      className={`mov-tipo-btn${filtros.carga === valor ? " is-activo" : ""}`}
                      aria-pressed={filtros.carga === valor}
                      onClick={() => setFiltros((f) => ({
                        ...f, carga: valor,
                        // Los que faltan se ven todos, sin importar de cuándo son.
                        ...(valor ? { desde: "", hasta: "" } : { desde: HACE_UN_MES(), hasta: HOY() }),
                      }))}>
                {texto}
              </button>
            ))}
          </div>
        )}
        <div className="mov-campos">
          <label className="deposito-field">
            <span>Desde</span>
            <input type="date" value={filtros.desde} onChange={cambiar("desde")} />
          </label>
          <label className="deposito-field">
            <span>Hasta</span>
            <input type="date" value={filtros.hasta} onChange={cambiar("hasta")} />
          </label>
          <label className="deposito-field mov-campo-servicio">
            <span>Servicio</span>
            <select className="deposito-select" value={filtros.deposito} onChange={cambiar("deposito")}>
              <option value="">Todos los servicios</option>
              {depositos.map((d) => (
                <option key={d.codigo} value={d.codigo}>
                  {d.nombre} (depósito {d.codigo}, {d.movimientos} mov.)
                </option>
              ))}
            </select>
          </label>
          <label className="deposito-field mov-campo-buscar">
            <span>Buscar</span>
            <input className="deposito-search" value={filtros.q} onChange={cambiar("q")}
                   placeholder="Número de pedido o nombre del servicio" />
          </label>
        </div>
      </div>

      {err && <div className="state error deposito-state" role="alert">{err}</div>}

      {hayCarga && (
        <p className="mov-aviso">
          Marcá un movimiento <strong>después</strong> de cargarlo en Flexxus. Mientras no esté marcado, la
          app le resta esas unidades al stock que dice Flexxus.
        </p>
      )}

      {resumen.total > rows.length && (
        <p className="mov-aviso">
          Mostrando los {formatNumber(rows.length)} más recientes de {formatNumber(resumen.total)}.
          Acotá las fechas o buscá un servicio para ver el resto.
        </p>
      )}

      <div className="deposito-table-wrapper">
        <table className="deposito-table mov-tabla" aria-label="Movimientos entre depósitos">
          <thead>
            <tr>
              <th scope="col">Fecha</th>
              <th scope="col">Movimiento</th>
              <th scope="col">Servicio</th>
              <th scope="col">Pedido</th>
              <th scope="col" className="deposito-th--numeric">Unidades</th>
              {hayResponsable && <th scope="col">Responsable</th>}
              {hayNumero && <th scope="col">N° Flexxus</th>}
              {hayCarga && <th scope="col">En Flexxus</th>}
            </tr>
          </thead>
          <tbody>
            {!rows.length && !cargando && (
              <tr><td colSpan={columnas} className="deposito-empty">
                No hay movimientos en ese rango de fechas.
              </td></tr>
            )}
            {rows.map((r) => {
              const servicio = ladoServicio(r);
              const esSalida = r.tipo === "salida";
              const estaAbierto = abierto === r.clave;
              return [
                <tr key={r.clave} className={`deposito-row${estaAbierto ? " deposito-row--expanded" : ""}`}>
                  <td className="mov-fecha">{formatoFechaHoraAr(r.fecha)}</td>
                  <td>
                    <span className={`mov-badge ${esSalida ? "mov-badge--salida" : "mov-badge--entrada"}`}>
                      <span aria-hidden="true">{esSalida ? "→ " : "← "}</span>
                      {esSalida ? "Salida a servicio" : "Devolución al central"}
                    </span>
                  </td>
                  <td>
                    <div className="mov-servicio">{servicio?.nombre || r.servicio || "—"}</div>
                    {r.sinDeposito
                      ? <span className="deposito-badge deposito-badge--warning">Sin depósito en Flexxus</span>
                      : <div className="mov-deposito">Depósito Flexxus {servicio?.codigo}</div>}
                  </td>
                  <td>
                    <div className="mov-pedido">#{pad7(r.pedidoId)}</div>
                    <button type="button" className="mov-detalle-btn"
                            aria-expanded={estaAbierto} onClick={() => abrir(r)}>
                      {estaAbierto ? "Ocultar detalle" : "Ver detalle"}
                    </button>
                  </td>
                  <td className="deposito-td--numeric">
                    <div className={`mov-unidades${r.unidades ? "" : " is-cero"}`}>{formatNumber(r.unidades)}</div>
                    <div className="mov-insumos">
                      {r.unidades ? `${r.lineas} ${r.lineas === 1 ? "insumo" : "insumos"}` : "sin unidades"}
                    </div>
                  </td>
                  {hayResponsable && <td>{r.responsable || "—"}</td>}
                  {hayNumero && (
                    <td>
                      {r.numeroMovimiento
                        ? <span className="deposito-code">{r.numeroMovimiento}</span>
                        : <span className="mov-insumos">Sin cargar</span>}
                    </td>
                  )}
                  {hayCarga && (
                    <td><Carga fila={r} ocupado={marcando === r.clave} onMarcar={marcar} /></td>
                  )}
                </tr>,

                estaAbierto && (
                  <tr key={`${r.clave}-det`} className="deposito-row--items-container">
                    <td colSpan={columnas}>
                      {!detalle ? (
                        <div className="deposito-state">Cargando el detalle…</div>
                      ) : (
                        <>
                          <div className="deposito-items-title">
                            Pedido #{pad7(r.pedidoId)} · {esSalida ? "salió hacia" : "volvió desde"}{" "}
                            {servicio?.nombre || r.servicio} · {formatNumber(detalle.unidades)} unidades
                          </div>
                          <table className="deposito-items-table">
                            <thead>
                              <tr>
                                <th scope="col">Código</th>
                                <th scope="col">Insumo</th>
                                <th scope="col" className="deposito-th--numeric">Cantidad</th>
                              </tr>
                            </thead>
                            <tbody>
                              {detalle.items.map((i, n) => (
                                <tr key={`${i.codigo || "s"}-${n}`}>
                                  <td><span className="deposito-product-code">{i.codigo || "—"}</span></td>
                                  <td>{i.nombre}</td>
                                  <td className="deposito-td--numeric">{formatNumber(i.cantidad)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </>
                      )}
                    </td>
                  </tr>
                ),
              ];
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
