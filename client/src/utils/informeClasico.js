// Cuentas del Informe clásico. Siempre sobre la lista completa y contra el total
// del mes: contaban sólo los 10 primeros como si fueran todos.

const num = (v) => Number(v || 0);
const suma = (l, k) => l.reduce((a, r) => a + num(r[k]), 0);
const DIAS = ["Dom", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"];

/** Porcentaje o promedio con coma y un decimal. */
export const decimal = (v, d = 1) =>
  num(v).toLocaleString("es-AR", { minimumFractionDigits: d, maximumFractionDigits: d });

export const diaSemana = (day) => {
  const [y, m, d] = String(day).slice(0, 10).split("-").map(Number);
  return new Date(y, m - 1, d).getDay();
};

/** Todos los días transcurridos del mes: los que no tuvieron pedidos van en cero. */
export function completarDias(byDay, year, month, ahora = new Date()) {
  const hoy = new Date(ahora.getTime() - 3 * 3600e3).toISOString().slice(0, 10);
  const mes = `${year}-${String(month).padStart(2, "0")}`;
  const porDia = new Map(byDay.map((d) => [d.day, d]));
  const dias = [];
  for (let n = 1; n <= new Date(year, month, 0).getDate(); n++) {
    const day = `${mes}-${String(n).padStart(2, "0")}`;
    if (day > hoy && !porDia.has(day)) continue;
    dias.push(porDia.get(day) || { day, pedidos: 0, monto: 0 });
  }
  return dias;
}

/** Promedio de pedidos de cada día de la semana (0 = domingo). */
export function promedioPorDiaSemana(dias) {
  const total = Array(7).fill(0), veces = Array(7).fill(0);
  for (const d of dias) { const w = diaSemana(d.day); total[w] += num(d.pedidos); veces[w]++; }
  return total.map((t, i) => (veces[i] ? t / veces[i] : 0));
}

export function kpisActividad(dias, enCurso) {
  if (!dias.length) return {};
  const vals = dias.map((d) => num(d.pedidos));
  const activos = vals.filter((v) => v > 0);
  if (!activos.length) return {};
  const avg = suma(dias, "pedidos") / dias.length;
  const desvio = Math.sqrt(vals.reduce((a, v) => a + (v - avg) ** 2, 0) / vals.length);
  const porDow = promedioPorDiaSemana(dias);
  const quincena = (f) => dias.filter((d) => f(Number(d.day.slice(8, 10)))).reduce((a, d) => a + num(d.pedidos), 0);
  const primera = quincena((n) => n <= 15), segunda = quincena((n) => n > 15);
  return {
    diasConPedidos: activos.length,
    diasTotal: dias.length,
    maxDia: dias[vals.indexOf(Math.max(...vals))],
    minActivo: Math.min(...activos),
    avg,
    cv: avg > 0 ? (desvio / avg) * 100 : 0,
    montoProm: suma(dias, "monto") / dias.length,
    // Con el mes a medio hacer, la segunda quincena siempre da de menos.
    tendenciaNum: !enCurso && primera > 0 ? ((segunda - primera) / primera) * 100 : null,
    maxDow: DIAS[porDow.indexOf(Math.max(...porDow))],
  };
}

/** Los productos que juntan el 80% de `total`. */
export function pareto(productos, total) {
  const out = [];
  let acum = 0;
  for (const p of [...productos].sort((a, b) => num(b.amount) - num(a.amount))) {
    if (total <= 0) break;
    acum += num(p.amount);
    out.push({ ...p, pct: (num(p.amount) / total) * 100, acumPct: (acum / total) * 100 });
    if (acum / total >= 0.8) break;
  }
  return out;
}

export function kpisInsumos(productos, totales) {
  if (!productos.length) return {};
  const paretoProducts = pareto(productos, totales.amount);
  const max = (f) => productos.reduce((a, p) => (f(p) > f(a) ? p : a));
  const unitario = (p) => (num(p.qty) > 0 ? num(p.amount) / num(p.qty) : 0);
  const caro = max(unitario);
  return {
    totalQty: totales.itemsCount,
    paretoProducts,
    paretoCount: paretoProducts.length,
    paretoTotal: productos.length,
    ticketUnitario: totales.itemsCount > 0 ? totales.amount / totales.itemsCount : 0,
    masPedido: max((p) => num(p.pedidos)),
    masCaro: { ...caro, unitPrice: unitario(caro) },
  };
}

/** Lo pedido sin servicio (administrativos) cuenta en el total, no como servicio. */
export function kpisServicios(filas, totalAmount) {
  const servicios = filas.filter((s) => s.serviceId != null && s.serviceId !== "");
  if (!servicios.length) return {};
  const por = (k) => [...servicios].sort((a, b) => num(b[k]) - num(a[k]));
  const top = (n) => (totalAmount > 0 ? (suma(por("amount").slice(0, n), "amount") / totalAmount) * 100 : 0);
  return {
    count: servicios.length,
    top1pct: top(1),
    top3pct: top(3),
    avgPedidosByService: suma(servicios, "pedidos") / servicios.length,
    conMasPedidos: por("pedidos")[0],
    conMasQty: por("qty")[0],
  };
}
