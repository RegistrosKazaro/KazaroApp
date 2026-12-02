import { describe, it, expect } from "vitest";
import { describirActividad as d } from "./actividad";

describe("describirActividad", () => {
  it("las entradas, buenas y fallidas", () => {
    expect(d({ metodo: "POST", ruta: "/auth/login", estado: 200 })).toBe("Entró al sistema");
    expect(d({ metodo: "POST", ruta: "/auth/login", estado: 401 })).toBe("Intentó entrar y no pudo");
  });
  it("las acciones del depósito, con el número de pedido", () => {
    expect(d({ metodo: "POST", ruta: "/deposito/orders/2034/confirm", estado: 200 })).toBe("Confirmó el pedido #0002034");
    expect(d({ metodo: "PUT", ruta: "/deposito/orders/1966/pickup", estado: 200 })).toBe("Marcó retirado el pedido #0001966");
    expect(d({ metodo: "PUT", ruta: "/deposito/orders/close/1966", estado: 200 })).toBe("Dejó listo para retirar el pedido #0001966");
    expect(d({ metodo: "PUT", ruta: "/deposito/orders/1966/close", estado: 200 })).toBe("Dejó listo para retirar el pedido #0001966");
    expect(d({ metodo: "DELETE", ruta: "/deposito/orders/7", estado: 200 })).toBe("Mandó a la papelera el pedido #0000007");
  });
  it("comparar no es aplicar", () => {
    expect(d({ metodo: "POST", ruta: "/admin/flexxus/stock/excel?aplicar=1", estado: 200 })).toBe("Aplicó el stock de Flexxus");
    expect(d({ metodo: "POST", ruta: "/admin/flexxus/stock/api?ceros=1&aplicar=1", estado: 200 })).toBe("Aplicó el stock de Flexxus");
    expect(d({ metodo: "POST", ruta: "/admin/flexxus/stock/excel", estado: 200 })).toBe("Comparó el stock con Flexxus (Excel), sin aplicar");
  });
  it("lo que no conoce se muestra igual", () => {
    expect(d({ metodo: "PUT", ruta: "/admin/algo-nuevo/3?x=1", estado: 200 })).toBe("PUT /admin/algo-nuevo/3");
  });
});
