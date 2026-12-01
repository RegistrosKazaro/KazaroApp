import { describe, it, expect } from "vitest";
import { completarDias, decimal, kpisActividad, kpisInsumos, kpisServicios, pareto, promedioPorDiaSemana } from "./informeClasico";

const dia = (n, pedidos, monto = 0) => ({ day: `2026-11-${String(n).padStart(2, "0")}`, pedidos, monto });
const fin = new Date("2026-12-05T15:00:00Z");

describe("días", () => {
  it("los días sin pedidos cuentan en cero", () => {
    const d = completarDias([dia(3, 4), dia(30, 2)], 2026, 11, fin);
    expect(d).toHaveLength(30);
    expect(d[2].pedidos).toBe(4);
    expect(kpisActividad(d, false)).toMatchObject({ diasConPedidos: 2, diasTotal: 30, avg: 0.2, minActivo: 2 });
  });
  it("el mes en curso llega hasta hoy, en hora argentina", () => {
    // 01:00 UTC del 11 todavía es el 10 en Argentina
    expect(completarDias([dia(3, 4)], 2026, 11, new Date("2026-11-11T01:00:00Z"))).toHaveLength(10);
  });
  it("el promedio de un día de semana incluye los que no tuvieron pedidos", () => {
    // noviembre de 2026 tiene 5 lunes
    expect(promedioPorDiaSemana(completarDias([dia(2, 10)], 2026, 11, fin))[1]).toBe(2);
  });
  it("las quincenas se parten en el día 15, y no con el mes en curso", () => {
    const d = completarDias([dia(1, 1), dia(2, 1), dia(15, 2), dia(16, 6)], 2026, 11, fin);
    expect(kpisActividad(d, false).tendenciaNum).toBe(50);
    expect(kpisActividad(d, true).tendenciaNum).toBeNull();
  });
  it("sin pedidos no inventa nada", () => {
    expect(kpisActividad(completarDias([], 2026, 11, fin), false)).toEqual({});
  });
});

describe("insumos", () => {
  const prods = Array.from({ length: 20 }, (_, i) => ({ name: `P${i}`, qty: 10, amount: 100, pedidos: i }));
  it("usa el total del mes y no sólo los primeros", () => {
    const k = kpisInsumos(prods, { amount: 2000, itemsCount: 200 });
    expect(k).toMatchObject({ totalQty: 200, paretoTotal: 20, paretoCount: 16, ticketUnitario: 10 });
    expect(k.masPedido.name).toBe("P19");
    expect(k.paretoProducts.at(-1).acumPct).toBe(80);
  });
  it("sin gasto no hay 80/20", () => {
    expect(pareto([{ amount: 0 }], 0)).toEqual([]);
  });
});

describe("servicios", () => {
  it("lo que no tiene servicio pesa en el total pero no es un servicio", () => {
    const k = kpisServicios([
      { serviceId: null, amount: 500, pedidos: 9, qty: 9 },
      { serviceId: 1, amount: 300, pedidos: 2, qty: 1 },
      { serviceId: 2, amount: 200, pedidos: 4, qty: 5 },
    ], 1000);
    expect(k).toMatchObject({ count: 2, top1pct: 30, top3pct: 50, avgPedidosByService: 3 });
    expect(k.conMasPedidos.serviceId).toBe(2);
  });
});

it("decimales con coma", () => expect(decimal(1234.56)).toBe("1.234,6"));
