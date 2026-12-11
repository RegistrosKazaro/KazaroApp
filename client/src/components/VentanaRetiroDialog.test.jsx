// Al marcar "listo para retirar" se pide día y horario: es lo que va en el mail.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import VentanaRetiroDialog from "./VentanaRetiroDialog";

const PEDIDO = { displayId: "0001825", servicioNombre: "SE - PARTIDO" };
const hoy = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Argentina/Cordoba" });

beforeEach(() => localStorage.clear());

describe("Ventana de retiro", () => {
  it("arranca hoy de 08 a 16, manda lo elegido y recuerda el horario", async () => {
    const onConfirmar = vi.fn();
    const user = userEvent.setup();
    const { unmount } = render(<VentanaRetiroDialog pedido={PEDIDO} onConfirmar={onConfirmar} onCancelar={() => {}} />);

    expect(screen.getByLabelText("Desde el día").value).toBe(hoy());
    const hasta = screen.getByLabelText("Hasta las");
    await user.clear(hasta);
    await user.type(hasta, "13:00");
    await user.click(screen.getByRole("button", { name: "Marcar listo y avisar" }));

    expect(onConfirmar).toHaveBeenCalledWith({ retiroFecha: hoy(), retiroDesde: "08:00", retiroHasta: "13:00" });
    unmount();
    render(<VentanaRetiroDialog pedido={PEDIDO} onConfirmar={() => {}} onCancelar={() => {}} />);
    expect(screen.getByLabelText("Hasta las").value).toBe("13:00");
  });

  it("no deja confirmar con el horario al revés", async () => {
    const user = userEvent.setup();
    render(<VentanaRetiroDialog pedido={PEDIDO} onConfirmar={() => {}} onCancelar={() => {}} />);
    const desde = screen.getByLabelText("De las");
    await user.clear(desde);
    await user.type(desde, "17:00");
    expect(screen.getByText(/tiene que ser antes/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Marcar listo y avisar" }).disabled).toBe(true);
  });

  it("muestra el error del servidor y se cancela con Escape", async () => {
    const onCancelar = vi.fn();
    const user = userEvent.setup();
    render(<VentanaRetiroDialog pedido={PEDIDO} error="No hay stock" onConfirmar={() => {}} onCancelar={onCancelar} />);
    expect(screen.getByText("No hay stock")).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(onCancelar).toHaveBeenCalled();
  });
});

describe("VentanaRetiroDialog en un pendiente", () => {
  it("deja liberar sólo una parte y manda las cantidades por insumo", async () => {
    const onConfirmar = vi.fn();
    const pedido = { displayId: "0000123", esPendiente: true, items: [
      { productId: 7, nombre: "Lavandina", cantidad: 4 },
      { productId: 9, nombre: "Bolsas", cantidad: 10 },
    ] };
    render(<VentanaRetiroDialog pedido={pedido} onConfirmar={onConfirmar} onCancelar={() => {}} />);
    fireEvent.change(screen.getByLabelText("Sale ahora de Lavandina"), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Sale ahora de Bolsas"), { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: /Marcar listo/ }));
    expect(onConfirmar).toHaveBeenCalledWith(expect.objectContaining({
      items: [{ productoId: 7, cantidad: 2 }, { productoId: 9, cantidad: 0 }],
    }));
  });

  it("no deja pasar más de lo pendiente", () => {
    const pedido = { displayId: "1", esPendiente: true, items: [{ productId: 7, nombre: "Lavandina", cantidad: 4 }] };
    render(<VentanaRetiroDialog pedido={pedido} onConfirmar={() => {}} onCancelar={() => {}} />);
    fireEvent.change(screen.getByLabelText("Sale ahora de Lavandina"), { target: { value: "5" } });
    expect(screen.getByRole("button", { name: /Marcar listo/ })).toBeDisabled();
  });
});
