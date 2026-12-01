// Sincronización automática del stock con Flexxus (sólo Kazaro, uniformes afuera).
//
// FLEXXUS_SYNC_MODO:
//   (vacío)  apagada. Es lo que hay por defecto.
//   prueba   lee Flexxus y registra qué cambiaría, SIN tocar el stock.
//   real     pisa el stock de la app con el de Flexxus.
// FLEXXUS_SYNC_MINUTOS: cada cuánto (15 si no se dice nada, mínimo 5).
//
// Una vez por día, y al arrancar, lee todo; el resto del tiempo, sólo lo modificado.
import { db } from "../db.js";
import { configDesdeEnv, crearClienteFlexxus } from "../integrations/flexxusClient.js";
import { leerStock, normalizeCode, readAppProducts } from "../integrations/flexxus.js";
import { cruceDeStock } from "../routes/admin.js";

const MIN = 60 * 1000;
// Se vuelve a pedir un rato ya leído: cubre relojes corridos y lo que se grabó
// en Flexxus mientras se leía. Releer un artículo no hace daño.
const SOLAPE = 30 * MIN;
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
  productos = readAppProducts,
}) {
  let desde = null;          // hasta dónde está leído; null = hay que leer todo
  let diaCompleto = null;    // día (hora Arg.) de la última lectura completa
  let doblesFlexxus = new Set();

  const cruce = (filas, conAplicar) =>
    cruzar({ query: { aplicar: conAplicar ? "1" : "", ceros: "1" } }, filas);

  return async function paso() {
    const inicio = reloj();
    const completa = desde === null || diaCompleto !== horaArg(inicio).slice(0, 10);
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
    if (filas.length) r = cruce(filas, aplicar);

    // Sólo se avanza si todo salió bien: si algo falló, la próxima vuelve a pedirlo.
    desde = inicio;
    if (completa) diaCompleto = horaArg(inicio).slice(0, 10);
    return {
      completa, leidas: leidas.length, omitidos: leidas.length - filas.length,
      cambiarian: r.cambios.length, aplicados: r.aplicados, aCero: r.enCero.length,
    };
  };
}

// Una corrida por vuelta deja rastro en flexxus_sync_log; alcanza con un mes.
function limpiarRegistro() {
  db.prepare(`DELETE FROM flexxus_sync_log WHERE created_at < datetime('now','-30 days')
              AND id NOT IN (SELECT id FROM flexxus_sync_log ORDER BY id LIMIT 20)`).run();
}

export function startFlexxusStockJob(env = process.env) {
  const modo = String(env.FLEXXUS_SYNC_MODO ?? "").trim().toLowerCase();
  if (!modo) return null;
  if (modo !== "prueba" && modo !== "real") {
    return console.warn(`[flexxus stock] FLEXXUS_SYNC_MODO no se entiende: "${modo}" (va "prueba" o "real")`);
  }
  const cfg = configDesdeEnv(env);
  if (!cfg) return console.warn("[flexxus stock] faltan las credenciales de Flexxus; no se sincroniza");

  const minutos = Math.max(5, Number(env.FLEXXUS_SYNC_MINUTOS) || 15);
  const paso = crearSincronizacion({
    cliente: crearClienteFlexxus({ ...cfg, timeoutMs: 90000 }), aplicar: modo === "real",
  });

  // setTimeout al terminar, y no setInterval: nunca hay dos corridas a la vez.
  const vuelta = async () => {
    try {
      const r = await paso();
      console.log(`[flexxus stock] (${modo}) ${r.completa ? "completa" : "parcial"}: ${r.leidas} leídos, ` +
        `${r.cambiarian} con diferencia, ${r.aplicados} aplicados, ${r.omitidos} omitidos`);
      if (r.completa) limpiarRegistro();
    } catch (e) {
      console.error(`[flexxus stock] (${modo}) ${e?.message || e}`);
    }
    setTimeout(vuelta, minutos * MIN).unref?.();
  };
  console.log(`[flexxus stock] sincronización en modo ${modo}, cada ${minutos} minutos`);
  setTimeout(vuelta, MIN).unref?.();
  return { modo, minutos };
}
