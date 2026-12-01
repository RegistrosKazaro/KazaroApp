// El contador de la barra salía vacío porque el carrito nunca lo exponía.
import { it, expect, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import CartProvider from "./CartProvider";
import useCart from "../hooks/useCart";

beforeEach(() => localStorage.clear());

function Prueba() {
  const { count, add, remove } = useCart();
  return (
    <>
      <output>{count}</output>
      <button onClick={() => add({ productId: 1, name: "A", qty: 25 })}>a</button>
      <button onClick={() => add({ productId: 2, name: "B" })}>b</button>
      <button onClick={() => remove(1)}>quitar</button>
    </>
  );
}

it("cuenta insumos distintos, no unidades", async () => {
  const user = userEvent.setup({ delay: null });
  render(<CartProvider><Prueba /></CartProvider>);
  expect(screen.getByRole("status")).toHaveTextContent("0");
  await user.click(screen.getByText("a"));
  await user.click(screen.getByText("a"));
  await user.click(screen.getByText("b"));
  expect(screen.getByRole("status")).toHaveTextContent("2");
  await user.click(screen.getByText("quitar"));
  expect(screen.getByRole("status")).toHaveTextContent("1");
});
