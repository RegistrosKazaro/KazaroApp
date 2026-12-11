// Sincronización automática del stock con Flexxus (sólo Kazaro, uniformes afuera).
//
// FLEXXUS_SYNC_MODO:
//   (vacío)  apagada. Es lo que hay por defecto.
//   prueba   lee Flexxus y registra qué cambiaría, SIN tocar el stock.
//   real     pisa el stock de la app con el de Flexxus.
// FLEXXUS_SYNC_MINUTOS: cada cuánto (15 si no se dice nada, mínimo 5).
//
// FLEXXUS_SYNC_AVISAR: a qué correo avisar si deja de sincronizar.
// FLEXXUS_SYNC_CORTE: desde cuándo se controla qué movimientos están cargados en
//   Flexxus (ver flexxusCargados.js). Sin esa fecha el modo real no arranca.
//
// Cada una hora, y al arrancar, lee todo; el resto del tiempo, sólo lo modificado.
// Es cada hora porque no se pudo probar que las transferencias entre depósitos
// cambien la fecha de modificación (01/12/2026): así, a lo sumo se atrasan eso.
import { db } from "../db.js";
import { configDesdeEnv, crearClienteFlexxus } from "../integrations/flexxusClient.js";
import { leerStock, normalizeCode, readAppProducts } from "../integrations/flexxus.js";
import { ajustesPorProducto, corteUtc, ensureTablasCargados } from "../integrations/flexxusCargados.js";
import { cruceDeStock } from "../routes/admin.js";
import { sendMail } from "./mailer.js";

const MIN = 60 * 1000;
// Se vuelve a pedir un rato ya leído: cubre relojes corridos y lo que se grabó
// en Flexxus mientras se leía. Releer un artículo no hace daño.
const SOLAPE = 30 * MIN;
const CADA_CUANTO_COMPLETA = 60 * MIN;
const MAX_DIAS_SIN_MOVIMIENTOS = 7;
const MAX_A_CERO = 0.3;

const horaArg = (ms) => new Date(ms - 3 * 60 * MIN).toISOString().slice(0, 19).replace("T", " ");

const repetidos = (codigos) => {
  const vistos = new Set(), dobles = new Set();
  for (const c of codigos.map(normalizeCode)) (vistos.has(c) ? dobles : vistos).add(c);
  return dobles;
};

/** Frenos de la lectura completa. Devuelve el motivo para no sincronizar, o null. */
export function motivoParaFrenar(filas, cruce, ahora) {
  if (!filas.length) return "Flexxus no devolvió artículos";
  // La base de prueba es una copia vieja: con eso no se pisa el stock real.
  const ultima = filas.reduce((m, f) => (f.modificado > m ? f.modificado : m), "");
  if (ultima < horaArg(ahora - MAX_DIAS_SIN_MOVIMIENTOS * 24 * 60 * MIN)) {
    return `el último movimiento en Flexxus es del ${ultima || "(sin fecha)"}: parece una base de prueba`;
  }
  const cruzan = cruce.resumen.matcheados;
  if (!cruzan) return "ningún código coincide con la app";
  if (cruce.enCero.length > cruzan * MAX_A_CERO) {
    return `dejaría en cero ${cruce.enCero.length} de ${cruzan} insumos`;
  }
  return null;
}

/**
 * Crea la sincronización. `paso()` hace una corrida y devuelve qué pasó.
 * Todo se puede inyectar para probarla sin Flexxus.
 */
export function crearSincronizacion({
  cliente, aplicar = false, reloj = Date.now, leer = leerStock, cruzar = cruceDeStock,
  productos = readAppProducts, corte = corteUtc,
}) {
  ensureTablasCargados(db);
  let desde = null;          // hasta dónde está leído; null = hay que leer todo
  let ultimaCompleta = null; // cuándo se leyó todo por última vez
  let doblesFlexxus = new Set();

  const cruce = (filas, conAplicar) =>
    cruzar({ query: { aplicar: conAplicar ? "1" : "", ceros: "1" } }, filas);

  const idDe = () => new Map(productos().map((p) => [normalizeCode(p.code), Number(p.productId)]));

  const guardados = () => new Map(
    db.prepare("SELECT producto_id AS id, stock FROM flexxus_stock").all().map((g) => [g.id, g.stock]));

  // Flexxus manda: si el stock de la app no es el que corresponde (se tildó un
  // movimiento, entró un ingreso, alguien lo cambió a mano) se corrige con lo
  // último que dijo Flexxus, aunque el artículo no venga en esta lectura.
  function porRecalcular(filas, ajustes, dobles) {
    const yaLeidas = new Set(filas.map((f) => normalizeCode(f.code)));
    const conocido = guardados();
    return productos().flatMap((p) => {
      const id = Number(p.productId), k = normalizeCode(p.code), flexxus = conocido.get(id);
      if (flexxus === undefined || yaLeidas.has(k) || dobles.has(k)) return [];
      return Math.max(0, flexxus - (ajustes.get(id) ?? 0)) === Number(p.stock) ? [] : [{ code: p.code, stock: flexxus }];
    });
  }

  /** Cambiaron en Flexxus sin cambiar la fecha: la lectura parcial no los vio. */
  function noAvisados(filas, ids, limite) {
    const conocido = guardados();
    return filas.filter((f) => {
      const antes = conocido.get(ids.get(normalizeCode(f.code)));
      return antes !== undefined && antes !== f.stock && f.modificado < limite;
    }).map((f) => f.code);
  }

  function recordar(filas, ids) {
    const up = db.prepare(`INSERT INTO flexxus_stock (producto_id, stock) VALUES (?,?)
      ON CONFLICT(producto_id) DO UPDATE SET stock = excluded.stock`);
    db.transaction(() => {
      for (const f of filas) {
        const id = ids.get(normalizeCode(f.code));
        if (id) up.run(id, f.stock);
      }
    })();
  }

  // forzarCompleta: la pide un aviso de Flexxus. Se lee todo porque no está probado
  // que las transferencias cambien la fecha de modificación.
  return async function paso({ forzarCompleta = false } = {}) {
    const inicio = reloj();
    const completa = forzarCompleta || desde === null || inicio - ultimaCompleta >= CADA_CUANTO_COMPLETA;
    const leidas = await leer(cliente, completa ? {} : { desde: horaArg(desde - SOLAPE) });

    if (completa) doblesFlexxus = repetidos(leidas.map((f) => f.code));
    // Un código repetido no dice cuál de los dos es: no se toca. En una lectura
    // parcial puede venir uno solo, por eso se recuerda de la completa.
    const doblesAhora = new Set([
      ...doblesFlexxus, ...repetidos(leidas.map((f) => f.code)), ...repetidos(productos().map((p) => p.code ?? "")),
    ]);
    const filas = leidas.filter((f) => !f.sinDato && !doblesAhora.has(normalizeCode(f.code)));

    let r = { aplicados: 0, cambios: [], enCero: [] };
    if (completa) {
      const previo = cruce(filas, false);
      const freno = motivoParaFrenar(leidas, previo, inicio);
      if (freno) throw new Error(`no se sincroniza: ${freno}`);
    }
    const ajustes = corte() ? ajustesPorProducto(db, corte()) : new Map();
    const ids = idDe();
    const perdidos = completa && desde !== null ? noAvisados(filas, ids, horaArg(desde - SOLAPE)) : [];
    const todas = aplicar ? [...filas, ...porRecalcular(filas, ajustes, doblesAhora)] : filas;
    if (todas.length) r = cruce(todas, aplicar);
    recordar(filas, ids);

    // Sólo se avanza si todo salió bien: si algo falló, la próxima vuelve a pedirlo.
    desde = inicio;
    if (completa) ultimaCompleta = inicio;
    return {
      completa, leidas: leidas.length, omitidos: leidas.length - filas.length,
      cambiarian: r.cambios.length, aplicados: r.aplicados, aCero: r.enCero.length,
      noAvisados: perdidos,
    };
  };
}

// Una corrida por vuelta deja rastro en flexxus_sync_log; alcanza con un mes.
function limpiarRegistro() {
  db.prepare(`DELETE FROM flexxus_sync_log WHERE created_at < datetime('now','-30 days')
              AND id NOT IN (SELECT id FROM flexxus_sync_log ORDER BY id LIMIT 20)`).run();
}

// Cuatro corridas seguidas mal (una hora): ya no es un corte pasajero.
const FALLAS_PARA_AVISAR = 4;

/** Avisa una vez cuando se cae y una cuando vuelve: nunca un mail por corrida. */
export function crearAviso({ para, enviar = sendMail }) {
  let fallas = 0, avisado = false;
  const mandar = async (subject, text) => {
    if (!para) return;
    try {
      await enviar({ to: para, subject, text, html: `<p>${text}</p>`, entityType: "flexxus_stock", entityId: "sync", empresaId: 1, exclusive: true });
    } catch (e) { console.warn("[flexxus stock] no se pudo avisar:", e?.message || e); }
  };
  return {
    async falla(motivo) {
      fallas += 1;
      if (avisado || fallas < FALLAS_PARA_AVISAR) return;
      avisado = true;
      await mandar("Flexxus: el stock dejó de sincronizarse", `Van ${fallas} intentos fallidos. Motivo: ${motivo}`);
    },
    async bien() {
      if (avisado) await mandar("Flexxus: el stock volvió a sincronizarse", "La última corrida salió bien.");
      fallas = 0; avisado = false;
    },
  };
}

// Un aviso de Flexxus adelanta la próxima corrida. Varios avisos juntos (un remito
// mueve muchos artículos) se juntan en una sola lectura, a lo sumo una por minuto.
const DEMORA_AVISO = MIN;
let despertador = null;

/** Lo llama el receptor de avisos. Si la sincronización está apagada, no hace nada. */
export function despertarSincronizacion() {
  despertador?.();
}

export function startFlexxusStockJob(env = process.env) {
  const modo = String(env.FLEXXUS_SYNC_MODO ?? "").trim().toLowerCase();
  if (!modo) return null;
  if (modo !== "prueba" && modo !== "real") {
    return console.warn(`[flexxus stock] FLEXXUS_SYNC_MODO no se entiende: "${modo}" (va "prueba" o "real")`);
  }
  const cfg = configDesdeEnv(env);
  if (!cfg) return console.warn("[flexxus stock] faltan las credenciales de Flexxus; no se sincroniza");

  if (modo === "real" && !corteUtc(env)) {
    return console.warn('[flexxus stock] el modo real necesita FLEXXUS_SYNC_CORTE (formato "2026-12-10 08:00"); no se sincroniza');
  }

  const minutos = Math.max(5, Number(env.FLEXXUS_SYNC_MINUTOS) || 15);
  const paso = crearSincronizacion({
    cliente: crearClienteFlexxus({ ...cfg, timeoutMs: 90000 }), aplicar: modo === "real",
  });

  const aviso = crearAviso({ para: String(env.FLEXXUS_SYNC_AVISAR ?? "").trim() });

  // setTimeout al terminar, y no setInterval: nunca hay dos corridas a la vez.
  let timer = null, proxima = 0, corriendo = false, avisada = false;
  const programar = (ms) => {
    clearTimeout(timer);
    proxima = Date.now() + ms;
    timer = setTimeout(vuelta, ms);
    timer.unref?.();
  };
  despertador = () => {
    avisada = true;
    if (!corriendo && proxima - Date.now() > DEMORA_AVISO) programar(DEMORA_AVISO);
  };
  const vuelta = async () => {
    corriendo = true;
    const porAviso = avisada;
    avisada = false;
    try {
      const r = await paso({ forzarCompleta: porAviso });
      console.log(`[flexxus stock] (${modo}) ${r.completa ? "completa" : "parcial"}${porAviso ? " por aviso" : ""}: ${r.leidas} leídos, ` +
        `${r.cambiarian} con diferencia, ${r.aplicados} aplicados, ${r.omitidos} omitidos`);
      if (r.noAvisados.length) {
        console.warn(`[flexxus stock] cambiaron sin avisar por fecha: ${r.noAvisados.join(", ")}`);
      }
      if (r.completa) limpiarRegistro();
      await aviso.bien();
    } catch (e) {
      console.error(`[flexxus stock] (${modo}) ${e?.message || e}`);
      await aviso.falla(e?.message || e);
    }
    corriendo = false;
    // Si llegaron avisos mientras corría, se vuelve a leer en un minuto.
    programar(avisada ? DEMORA_AVISO : minutos * MIN);
  };
  console.log(`[flexxus stock] sincronización en modo ${modo}, cada ${minutos} minutos (y al llegar un aviso)`);
  programar(MIN);
  return { modo, minutos };
}
