// Ingreso de mercadería: la pantalla donde el stock sube.
//
// Lo que se vigila acá es el reparto de responsabilidades. El depósito carga lo
// que contó; compras factura. Las cantidades de la factura arrancan iguales a
// las del remito a propósito: si compras tiene que cambiar una, es porque hay
// una diferencia real, y entonces la pantalla tiene que decir cuál y cuánto, no
// un "no se pudo".
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../api/client", () => ({ api: { get: vi.fn(), post: vi.fn() } }));

import { api } from "../api/client";
import IngresosDeposito from "./IngresosDeposito";

const ROWS = [
  { id: 7, proveedor: "QUIMICA DEL SUR", numero: "R-00012345", fecha: "2026-10-28",
    estado: "cargado", lineas: 2, unidades: 60, facturaNumero: null },
];

const DETALLE = {
  id: 7, proveedor: "QUIMICA DEL SUR", numero: "R-00012345", fecha: "2026-10-28",
  estado: "cargado", observaciones: "", items: [
    { id: 101, productoId: 40, nombre: "DETERGENTE KAZARO X 5 LTS", codigo: "100000032", cantidad: 50, precioUnitario: null },
    { id: 102, productoId: 50, nombre: "JARRA MEDIDORA 1 LTS", codigo: "01481", cantidad: 10, precioUnitario: null },
  ],
};

const PROVEEDORES = [
  { id: 3, razonSocial: "QUIMICA DEL SUR", cuit: "30-12345678-1", activo: 1 },
  { id: 4, razonSocial: "DADO DE BAJA SA", cuit: "20-12345678-6", activo: 0 },
];

const BUSQUEDA = [
  { id: 40, name: "DETERGENTE KAZARO X 5 LTS", code: "100000032", price: 5000, stock: 120 },
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(window, "confirm").mockReturnValue(true);
  api.get.mockImplementation((url) => {
    if (url === "/deposito/ingresos") return Promise.resolve({ data: { rows: ROWS } });
    if (url === "/deposito/productos") return Promise.resolve({ data: BUSQUEDA });
    if (url === "/deposito/proveedores") return Promise.resolve({ data: { rows: PROVEEDORES } });
    return Promise.resolve({ data: DETALLE });
  });
  api.post.mockResolvedValue({ data: { ok: true, remitos: 1, lineas: 2, unidades: 60 } });
});

/** Abre el panel de factura. Se busca por número de remito y no por proveedor:
 *  cuando hay varios remitos del mismo proveedor, el nombre se repite. */
const abrirFactura = async (user) => {
  render(<IngresosDeposito />);
  const fila = (await screen.findByText("R-00012345")).closest("tr");
  await user.click(within(fila).getByRole("button", { name: "Conciliar" }));
  const titulo = await screen.findByText("Conciliar con la factura del proveedor");
  return titulo.closest(".deposito-items-panel");
};

/* Una factura del proveedor suele cubrir varios remitos. */
const OTRO = { id: 9, proveedor: "QUIMICA DEL SUR", numero: "R-00012999", fecha: "2026-10-29",
  estado: "cargado", lineas: 1, unidades: 5, facturaNumero: null };
const DETALLE_OTRO = { ...OTRO, observaciones: "", items: [
  { id: 201, productoId: 60, nombre: "LAVANDINA X 5 LTS", codigo: "01999", cantidad: 5, precioUnitario: null },
] };
const AJENO = { id: 11, proveedor: "OTRO PROVEEDOR", numero: "R-55555", fecha: "2026-10-29",
  estado: "cargado", lineas: 1, unidades: 1, facturaNumero: null };

/** Deja en la lista el remito de siempre, otro del mismo proveedor y uno ajeno. */
function conVariosRemitos() {
  api.get.mockImplementation((url) => {
    if (url === "/deposito/ingresos") return Promise.resolve({ data: { rows: [ROWS[0], OTRO, AJENO] } });
    if (url === "/deposito/productos") return Promise.resolve({ data: BUSQUEDA });
    if (url === "/deposito/ingresos/9") return Promise.resolve({ data: DETALLE_OTRO });
    return Promise.resolve({ data: DETALLE });
  });
}

describe("Ingreso de mercadería", () => {
  it("ofrece sumar otros remitos del mismo proveedor, y sólo de ese", async () => {
    conVariosRemitos();
    const user = userEvent.setup();
    const panel = await abrirFactura(user);

    // El de otro proveedor no puede entrar: una factura la emite uno solo.
    expect(within(panel).getByText("R-00012999")).toBeTruthy();
    expect(within(panel).queryByText("R-55555")).toBeNull();
  });

  it("sumar un remito trae sus insumos y manda los dos ids", async () => {
    conVariosRemitos();
    api.post.mockResolvedValue({ data: { ok: true, remitos: 2, lineas: 3, unidades: 65 } });
    const user = userEvent.setup();
    const panel = await abrirFactura(user);

    await user.click(within(panel).getByRole("checkbox"));
    expect(await within(panel).findByText("LAVANDINA X 5 LTS")).toBeTruthy();

    await user.type(screen.getByPlaceholderText("A-0001-00001234"), "A-0001-00009999");
    await user.click(within(panel).getByRole("button", { name: /Asociar factura/ }));

    await waitFor(() => expect(api.post).toHaveBeenCalled());
    const [, body] = api.post.mock.calls[0];
    expect(body.ingresoIds).toEqual([7, 9]);
    expect(body.lineas.map((l) => l.itemId)).toEqual([101, 102, 201]);
    expect(await screen.findByText(/2 remitos: entraron 65 unidades/)).toBeTruthy();
  });

  it("destildar un remito le saca los insumos", async () => {
    conVariosRemitos();
    const user = userEvent.setup();
    const panel = await abrirFactura(user);

    await user.click(within(panel).getByRole("checkbox"));
    expect(await within(panel).findByText("LAVANDINA X 5 LTS")).toBeTruthy();

    await user.click(within(panel).getByRole("checkbox"));
    await waitFor(() => expect(within(panel).queryByText("LAVANDINA X 5 LTS")).toBeNull());

    await user.type(screen.getByPlaceholderText("A-0001-00001234"), "A-1");
    await user.click(within(panel).getByRole("button", { name: /Asociar factura/ }));
    await waitFor(() => expect(api.post).toHaveBeenCalled());
    expect(api.post.mock.calls[0][1].ingresoIds).toEqual([7]);
  });

  it("lista los remitos y marca los que esperan factura", async () => {
    render(<IngresosDeposito />);
    const fila = (await screen.findByText("QUIMICA DEL SUR")).closest("tr");

    expect(within(fila).getByText("R-00012345")).toBeTruthy();
    expect(within(fila).getByText("sin factura")).toBeTruthy();
    // La fecha es texto YYYY-MM-DD y se muestra tal cual: pasarla por Date la
    // corría un día por zona horaria.
    expect(within(fila).getByText("2026-10-28")).toBeTruthy();
  });

  it("arranca en los remitos sin facturar, que es el trabajo pendiente", async () => {
    render(<IngresosDeposito />);
    await waitFor(() => expect(api.get).toHaveBeenCalledWith(
      "/deposito/ingresos", { params: { estado: "cargado" } }
    ));
  });

  it("al facturar, las cantidades arrancan iguales a las del remito", async () => {
    const user = userEvent.setup();
    const panel = await abrirFactura(user);

    // Si arrancaran vacías, compras tendría que recopiar el remito a mano y
    // cualquier dedazo pasaría por "diferencia con la factura".
    // Por fila hay dos campos: cantidad y precio.
    const campos = within(panel).getAllByRole("spinbutton");
    expect(campos[0].value).toBe("50");
    expect(campos[2].value).toBe("10");
  });

  it("asociar la factura manda lo que el servidor espera y avisa cuánto entró", async () => {
    const user = userEvent.setup();
    const panel = await abrirFactura(user);

    await user.type(screen.getByPlaceholderText("A-0001-00001234"), "A-0001-00009999");
    await user.click(within(panel).getByRole("button", { name: /Asociar factura/ }));

    await waitFor(() => expect(api.post).toHaveBeenCalled());
    const [url, body] = api.post.mock.calls[0];
    expect(url).toBe("/deposito/ingresos/7/factura");
    expect(body.numeroFactura).toBe("A-0001-00009999");
    expect(body.lineas).toEqual([
      { itemId: 101, cantidad: 50, precioUnitario: null },
      { itemId: 102, cantidad: 10, precioUnitario: null },
    ]);
    expect(await screen.findByText(/entraron 60 unidades/)).toBeTruthy();
  });

  it("el precio unitario que se escribe llega como número", async () => {
    const user = userEvent.setup();
    const panel = await abrirFactura(user);

    await user.type(screen.getByPlaceholderText("A-0001-00001234"), "A-1");
    const campos = within(panel).getAllByRole("spinbutton");
    await user.type(campos[1], "3450.5");   // precio de la primera línea
    await user.click(within(panel).getByRole("button", { name: /Asociar factura/ }));

    await waitFor(() => expect(api.post).toHaveBeenCalled());
    expect(api.post.mock.calls[0][1].lineas[0].precioUnitario).toBe(3450.5);
  });

  it("no asocia sin número de factura", async () => {
    const user = userEvent.setup();
    const panel = await abrirFactura(user);

    expect(within(panel).getByRole("button", { name: /Asociar factura/ }).disabled).toBe(true);
  });

  it("pide confirmación antes de tocar el stock", async () => {
    const user = userEvent.setup();
    window.confirm.mockReturnValue(false);
    const panel = await abrirFactura(user);

    await user.type(screen.getByPlaceholderText("A-0001-00001234"), "A-1");
    await user.click(within(panel).getByRole("button", { name: /Asociar factura/ }));

    expect(window.confirm).toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it("si el servidor rechaza por diferencia, dice en qué línea y cuánto", async () => {
    api.post.mockRejectedValue({
      response: { data: {
        error: "La factura no coincide con el remito en 1 línea(s)",
        diferencias: [{ itemId: 101, remito: 50, factura: 48 }],
      } },
    });
    const user = userEvent.setup();
    const panel = await abrirFactura(user);

    await user.type(screen.getByPlaceholderText("A-0001-00001234"), "A-1");
    await user.click(within(panel).getByRole("button", { name: /Asociar factura/ }));

    // Con el nombre del insumo, no con el id de la línea: el que lo lee está
    // mirando una factura de papel.
    expect(await screen.findByText(
      /DETERGENTE KAZARO X 5 LTS: el remito dice 50, la factura 48/
    )).toBeTruthy();
  });

  it("cargar un remito: busca el insumo, lo agrega y lo manda sin tocar el stock", async () => {
    const user = userEvent.setup();
    render(<IngresosDeposito />);
    await user.click(await screen.findByRole("button", { name: "Cargar remito" }));
    const panel = (await screen.findByText("Cargar un remito que ya controlaste"))
      .closest(".deposito-items-panel");

    // Sólo los activos de la ficha.
    expect(within(panel).queryByRole("option", { name: /DADO DE BAJA/ })).toBeNull();
    await user.selectOptions(within(panel).getByLabelText("Proveedor"), "3");
    await user.type(within(panel).getByLabelText("N° de remito"), "R-999");

    await user.type(within(panel).getByPlaceholderText(/Agregar insumo/), "deterg");
    await user.click(await screen.findByText("DETERGENTE KAZARO X 5 LTS"));

    const cantidad = within(panel).getByRole("spinbutton");
    await user.clear(cantidad);
    await user.type(cantidad, "50");
    await user.click(within(panel).getByRole("button", { name: "Cargar remito" }));

    await waitFor(() => expect(api.post).toHaveBeenCalled());
    expect(api.post.mock.calls[0]).toEqual(["/deposito/ingresos", expect.objectContaining({
      proveedorId: 3, numero: "R-999",
      items: [{ productoId: 40, cantidad: 50 }],
    })]);
    expect(await screen.findByText(/El stock sube cuando se asocie la factura/)).toBeTruthy();
  });

  it("con orden de compra: completa lo que falta recibir y manda la orden con el remito", async () => {
    const user = userEvent.setup();
    const ORDEN = { id: 5, numero: "OC 00000005", fecha: "2026-12-10", entrega: "parcial", items: [
      { productoId: 40, nombre: "DETERGENTE KAZARO X 5 LTS", codigo: "100000032", cantidad: 100, recibido: 60, pendiente: 40 },
      { productoId: 50, nombre: "JARRA MEDIDORA 1 LTS", codigo: "01481", cantidad: 5, recibido: 5, pendiente: 0 },
    ] };
    const base = api.get.getMockImplementation();
    api.get.mockImplementation((url, cfg) => url === "/deposito/ordenes-compra"
      ? Promise.resolve({ data: { rows: [ORDEN] } }) : base(url, cfg));
    render(<IngresosDeposito />);
    await user.click(await screen.findByRole("button", { name: "Cargar remito" }));
    const panel = (await screen.findByText("Cargar un remito que ya controlaste")).closest(".deposito-items-panel");
    await user.selectOptions(within(panel).getByLabelText("Proveedor"), "3");
    await user.selectOptions(await within(panel).findByLabelText("Orden de compra"), "5");
    await user.type(within(panel).getByLabelText("N° de remito"), "R-1000");

    // Sólo lo que falta (la jarra ya llegó completa) y sin buscador de insumos.
    expect(within(panel).getAllByRole("spinbutton").map((x) => x.value)).toEqual(["40"]);
    expect(within(panel).queryByPlaceholderText(/Agregar insumo/)).toBeNull();
    await user.click(within(panel).getByRole("button", { name: "Cargar remito" }));
    await waitFor(() => expect(api.post).toHaveBeenCalled());
    expect(api.post.mock.calls[0][1]).toMatchObject({ ordenCompraId: 5, items: [{ productoId: 40, cantidad: 40 }] });
  });

  it("no deja cargar un remito sin insumos", async () => {
    const user = userEvent.setup();
    render(<IngresosDeposito />);
    await user.click(await screen.findByRole("button", { name: "Cargar remito" }));
    const panel = (await screen.findByText("Cargar un remito que ya controlaste"))
      .closest(".deposito-items-panel");

    await user.selectOptions(await within(panel).findByLabelText("Proveedor"), "3");
    await user.type(within(panel).getByLabelText("N° de remito"), "R-1");

    expect(within(panel).getByRole("button", { name: "Cargar remito" }).disabled).toBe(true);
  });

  it("un remito ya facturado se ve, no se vuelve a facturar", async () => {
    api.get.mockImplementation((url) => {
      if (url === "/deposito/ingresos") return Promise.resolve({ data: { rows: [
        { ...ROWS[0], estado: "facturado", facturaNumero: "A-0001-00009999" },
      ] } });
      return Promise.resolve({ data: { ...DETALLE, estado: "facturado",
        factura_numero: "A-0001-00009999",
        items: [{ ...DETALLE.items[0], precioUnitario: 3450.5 }] } });
    });
    const user = userEvent.setup();
    render(<IngresosDeposito />);
    const fila = (await screen.findByText("QUIMICA DEL SUR")).closest("tr");
    expect(within(fila).getByText("A-0001-00009999")).toBeTruthy();

    await user.click(within(fila).getByRole("button", { name: "Ver" }));

    expect(await screen.findByText(/el stock ya subió/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Asociar factura/ })).toBeNull();
  });

  /* Remito con ficha de proveedor: la factura va completa y tiene que cerrar. */
  it("con ficha: pide letra, IVA y total, y no deja asociar si no cierra", async () => {
    const conFicha = { ...DETALLE, proveedor_id: 3, ficha: {
      id: 3, razonSocial: "QUIMICA DEL SUR", cuit: "30-12345678-1", condicionIva: 1,
      condicionNombre: "IVA Responsable Inscripto", letras: ["A", "M"], provincias: ["Córdoba", "Mendoza"] } };
    api.get.mockImplementation((url) => {
      if (url === "/deposito/ingresos") return Promise.resolve({ data: { rows: ROWS } });
      return Promise.resolve({ data: conFicha });
    });
    const user = userEvent.setup();
    const panel = await abrirFactura(user);

    // El campo de número suelto es del flujo viejo.
    expect(screen.queryByPlaceholderText("A-0001-00001234")).toBeNull();
    // Sólo las letras que puede hacer un Responsable Inscripto.
    expect(within(panel).getAllByRole("option").map((o) => o.textContent)).toEqual(expect.arrayContaining(["A", "M"]));
    expect(within(panel).queryByRole("option", { name: "C" })).toBeNull();

    await user.type(within(panel).getByPlaceholderText("00001"), "3");
    await user.type(within(panel).getByPlaceholderText("00001234"), "1234");
    await user.type(within(panel).getByLabelText("Neto 21%"), "1000");
    await user.click(within(panel).getByRole("button", { name: "+ Percepción" }));
    await user.selectOptions(within(panel).getByLabelText("Tipo de percepción"), "IIBB");
    await user.selectOptions(within(panel).getByLabelText("Provincia de la percepción"), "Córdoba");
    await user.type(within(panel).getByLabelText("Importe de la percepción"), "12.34");

    const boton = within(panel).getByRole("button", { name: /Asociar factura/ });
    await user.type(within(panel).getByLabelText("Total del comprobante"), "1222.35");
    expect(within(panel).getByText(/no cierra/)).toBeTruthy();
    expect(boton.disabled).toBe(true);

    await user.clear(within(panel).getByLabelText("Total del comprobante"));
    await user.type(within(panel).getByLabelText("Total del comprobante"), "1222.34");
    expect(within(panel).getByText(/cierra con el total/)).toBeTruthy();
    await user.click(boton);

    await waitFor(() => expect(api.post).toHaveBeenCalled());
    const body = api.post.mock.calls[0][1];
    expect(body.numeroFactura).toBeUndefined();
    expect(body.comprobante).toEqual({
      letra: "A", puntoVenta: 3, numero: 1234,
      alicuotas: [{ alicuota: 21, neto: 1000, iva: null }],
      percepciones: [{ tipo: "IIBB", jurisdiccion: "Córdoba", importe: 12.34 }],
      noGravado: 0, exento: 0, impuestosInternos: 0, total: 1222.34,
    });
  });
});
