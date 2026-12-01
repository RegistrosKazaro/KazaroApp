// Movimientos entre depósitos (rediseño 27/11/2026).
//
// Lo importante: que se entienda de un vistazo si es una salida o una
// devolución y de qué servicio, y que no mienta sobre el número de Flexxus
// mientras no esté enganchado.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../api/client", () => ({ api: { get: vi.fn() } }));

import { api } from "../api/client";
import MovimientosDeposito from "./MovimientosDeposito";

const CENTRAL = { codigo: "001", nombre: "DEPOSITO CENTRAL" };

const FILAS = [
  { clave: "d1444", tipo: "salida", comprobante: "MD", pedidoId: 1444,
    referencia: "OP-0001444", fecha: "2026-10-15 13:02:28",
    origen: CENTRAL, destino: { codigo: "626", nombre: "DEPOSITO 626" },
    servicio: "MANTENIMIENTO DE PARQUE CHATEAU", lineas: 1, unidades: 200,
    numeroMovimiento: null, estadoEnvio: null, sinDeposito: false,
    responsable: "German Gonzalez" },
  { clave: "v1437", tipo: "entrada", comprobante: "MD", pedidoId: 1437,
    referencia: "OP-0001437", fecha: "2026-10-14 09:10:00",
    origen: { codigo: "343", nombre: "DEPOSITO 343" }, destino: CENTRAL,
    servicio: "DYASA S.A", lineas: 2, unidades: 50,
    numeroMovimiento: "0001-00037813", estadoEnvio: "enviado", sinDeposito: false,
    responsable: "Encargado Deposito" },
  { clave: "d1441", tipo: "salida", comprobante: "MD", pedidoId: 1441,
    referencia: "OP-0001441", fecha: "2026-10-14 18:27:00",
    origen: CENTRAL, destino: { codigo: null, nombre: null },
    servicio: null, lineas: 5, unidades: 83,
    numeroMovimiento: null, estadoEnvio: null, sinDeposito: true, responsable: null },
];

const POR_TIPO = { salida: { movimientos: 2, unidades: 283 }, entrada: { movimientos: 1, unidades: 50 } };

const DETALLE = {
  ok: true, clave: "d1444", pedidoId: 1444, tipo: "salida", referencia: "OP-0001444",
  unidades: 200,
  items: [{ codigo: "004", nombre: "BOLSA NEGRA 80*100", cantidad: 200, precio: 80, subtotal: 16000 }],
};

const respuesta = (filas, extra = {}) =>
  ({ data: { rows: filas, total: filas.length, unidades: 333, porTipo: POR_TIPO, ...extra } });

beforeEach(() => {
  vi.clearAllMocks();
  api.get.mockImplementation((url) => {
    if (url === "/deposito/movimientos/depositos") {
      return Promise.resolve({ data: { depositos: [
        { codigo: "626", nombre: "DEPOSITO 626", movimientos: 12 },
        { codigo: "343", nombre: "DEPOSITO 343", movimientos: 4 },
      ]}});
    }
    if (url.startsWith("/deposito/movimientos/")) return Promise.resolve({ data: DETALLE });
    return Promise.resolve(respuesta(FILAS));
  });
});

const filaDe = async (pedido) => (await screen.findByText(pedido)).closest("tr");

describe("Movimientos entre depósitos", () => {
  it("una salida se lee como salida, con el servicio, las unidades y quién la hizo", async () => {
    render(<MovimientosDeposito />);
    const fila = await filaDe("#0001444");
    expect(within(fila).getByText("Salida a servicio")).toBeTruthy();
    expect(within(fila).getByText("DEPOSITO 626")).toBeTruthy();
    expect(within(fila).getByText("Depósito Flexxus 626")).toBeTruthy();
    expect(within(fila).getByText("200")).toBeTruthy();
    expect(within(fila).getByText("German Gonzalez")).toBeTruthy();
  });

  it("una devolución se lee como devolución y muestra el servicio de donde volvió", async () => {
    render(<MovimientosDeposito />);
    const fila = await filaDe("#0001437");
    expect(within(fila).getByText("Devolución al central")).toBeTruthy();
    expect(within(fila).getByText("DEPOSITO 343")).toBeTruthy();
  });

  it("si todavía no se cargó en Flexxus, lo dice en vez de inventar un número", async () => {
    render(<MovimientosDeposito />);
    const fila = await filaDe("#0001444");
    expect(within(fila).getByText("Sin cargar")).toBeTruthy();
  });

  it("y cuando sí se cargó, muestra el número de Flexxus", async () => {
    render(<MovimientosDeposito />);
    const fila = await filaDe("#0001437");
    expect(within(fila).getByText("0001-00037813")).toBeTruthy();
  });

  it("mientras ningún movimiento tenga número de Flexxus, esa columna no aparece", async () => {
    api.get.mockImplementation((url) => url === "/deposito/movimientos/depositos"
      ? Promise.resolve({ data: { depositos: [] } })
      : Promise.resolve(respuesta([FILAS[0], FILAS[2]])));
    render(<MovimientosDeposito />);
    await filaDe("#0001444");
    expect(screen.queryByRole("columnheader", { name: "N° Flexxus" })).toBeNull();
  });

  it("marca el servicio que no tiene depósito en Flexxus", async () => {
    render(<MovimientosDeposito />);
    const fila = await filaDe("#0001441");
    expect(within(fila).getByText("Sin depósito en Flexxus")).toBeTruthy();
  });

  it("muestra los totales de salidas y devoluciones por separado", async () => {
    render(<MovimientosDeposito />);
    expect(await screen.findByText("283")).toBeTruthy();
    expect(screen.getByText("2 movimientos")).toBeTruthy();
    expect(screen.getByText("1 movimientos")).toBeTruthy();
  });

  it("avisa cuando hay más movimientos de los que se muestran", async () => {
    api.get.mockImplementation((url) => url === "/deposito/movimientos/depositos"
      ? Promise.resolve({ data: { depositos: [] } })
      : Promise.resolve(respuesta(FILAS, { total: 319 })));
    render(<MovimientosDeposito />);
    expect(await screen.findByText(/Mostrando los 3 más recientes de 319/)).toBeTruthy();
  });

  it("Ver detalle trae los insumos del movimiento", async () => {
    const user = userEvent.setup({ delay: null });
    render(<MovimientosDeposito />);
    const fila = await filaDe("#0001444");
    await user.click(within(fila).getByRole("button", { name: "Ver detalle" }));

    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/deposito/movimientos/d1444"));
    expect(await screen.findByText("BOLSA NEGRA 80*100")).toBeTruthy();
    expect(screen.getByText(/salió hacia DEPOSITO 626/)).toBeTruthy();
  });

  it("Ocultar detalle lo cierra", async () => {
    const user = userEvent.setup({ delay: null });
    render(<MovimientosDeposito />);
    const fila = await filaDe("#0001444");
    await user.click(within(fila).getByRole("button", { name: "Ver detalle" }));
    await screen.findByText("BOLSA NEGRA 80*100");

    await user.click(within(fila).getByRole("button", { name: "Ocultar detalle" }));
    await waitFor(() => expect(screen.queryByText("BOLSA NEGRA 80*100")).toBeNull());
  });

  it("filtrar por tipo vuelve a pedir sólo ese tipo", async () => {
    const user = userEvent.setup({ delay: null });
    render(<MovimientosDeposito />);
    await filaDe("#0001444");

    const boton = screen.getByRole("button", { name: "Salidas a servicios" });
    await user.click(boton);
    expect(boton.getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => {
      const ultima = api.get.mock.calls.filter(([u]) => u === "/deposito/movimientos").at(-1);
      expect(ultima[1].params.tipo).toBe("salida");
    });
  });

  it("el filtro de servicio se arma con los que tienen movimientos", async () => {
    render(<MovimientosDeposito />);
    const select = await screen.findByLabelText("Servicio");
    expect(await within(select).findByText(/DEPOSITO 626 \(depósito 626, 12 mov\.\)/)).toBeTruthy();
  });

  it("arranca con el último mes, no con todo el histórico", async () => {
    render(<MovimientosDeposito />);
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    const primera = api.get.mock.calls.find(([u]) => u === "/deposito/movimientos");
    expect(primera[1].params.desde).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(primera[1].params.hasta).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("sin movimientos lo dice", async () => {
    api.get.mockImplementation((url) =>
      url === "/deposito/movimientos/depositos"
        ? Promise.resolve({ data: { depositos: [] } })
        : Promise.resolve({ data: { rows: [], total: 0, unidades: 0 } }));
    render(<MovimientosDeposito />);
    expect(await screen.findByText("No hay movimientos en ese rango de fechas.")).toBeTruthy();
  });
});

describe("Control de lo cargado en Flexxus", () => {
  const conCarga = (estados) => {
    api.put = vi.fn().mockResolvedValue({ data: { ok: true } });
    const filas = FILAS.map((f, i) => ({ ...f, carga: estados[i] }));
    api.get.mockImplementation((url) => Promise.resolve(
      url === "/deposito/movimientos/depositos" ? { data: { depositos: [] } }
        : respuesta(filas, { controlaCarga: true, faltanCargar: 2 })));
    render(<MovimientosDeposito />);
    return userEvent.setup({ delay: null });
  };

  it("apagado: no muestra nada de esto", async () => {
    render(<MovimientosDeposito />);
    await screen.findByText("#0001444");
    expect(screen.queryByText("En Flexxus")).not.toBeInTheDocument();
    expect(screen.queryByText(/Falta cargar/)).not.toBeInTheDocument();
  });

  it("marca, desmarca y avisa si cambió; lo anterior al corte no se toca", async () => {
    const user = conCarga(["no", "si", "cambio"]);
    await user.click(await screen.findByRole("button", { name: "Marcar #0001444 como cargado" }));
    expect(api.put).toHaveBeenCalledWith("/deposito/movimientos/d1444/cargado", { cargado: true });
    await user.click(await screen.findByRole("button", { name: "Desmarcar #0001437" }));
    expect(api.put).toHaveBeenLastCalledWith("/deposito/movimientos/v1437/cargado", { cargado: false });
    expect(screen.getByText(/Cambió después de cargarlo/)).toBeInTheDocument();
  });

  it("los anteriores al corte no tienen botón", async () => {
    conCarga([null, null, null]);
    await screen.findByText("En Flexxus");
    expect(screen.queryByRole("button", { name: /cargado/ })).not.toBeInTheDocument();
  });

  it("'Falta cargar' los pide todos, sin límite de fecha", async () => {
    const user = conCarga(["no", "si", "cambio"]);
    await user.click(await screen.findByRole("button", { name: "Falta cargar en Flexxus (2)" }));
    await waitFor(() => {
      const p = api.get.mock.calls.filter(([u]) => u === "/deposito/movimientos").at(-1)[1].params;
      expect(p).toMatchObject({ carga: "pendientes", desde: undefined, hasta: undefined });
    });
  });

  it("si no se pudo guardar, lo dice", async () => {
    const user = conCarga(["no", "si", "cambio"]);
    api.put.mockRejectedValue({ response: { data: { error: "No se pudo guardar" } } });
    await user.click(await screen.findByRole("button", { name: "Marcar #0001444 como cargado" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("No se pudo guardar");
  });
});
