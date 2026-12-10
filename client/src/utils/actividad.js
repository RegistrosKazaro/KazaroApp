// Qué hizo cada fila del registro de actividad, en palabras. El servidor guarda
// método y ruta; acá se traducen. Lo que no está en la lista se muestra tal cual,
// así nunca se pierde una acción aunque sea nueva.

const N = (id) => `#${String(id).padStart(7, "0")}`;

const REGLAS = [
  [/^POST \/auth\/login$/, (_, ok) => (ok ? "Entró al sistema" : "Intentó entrar y no pudo")],

  // Pedidos en el depósito
  [/^POST \/deposito\/orders\/(\d+)\/confirm$/, (m) => `Confirmó el pedido ${N(m[1])}`],
  [/^PUT \/deposito\/orders\/(\d+)\/pickup$/, (m) => `Marcó retirado el pedido ${N(m[1])}`],
  [/^PUT \/deposito\/orders\/(\d+)\/items$/, (m) => `Cambió los insumos del pedido ${N(m[1])}`],
  [/^PUT \/deposito\/orders\/(\d+)\/pendiente\/cantidades$/, (m) => `Cambió las cantidades pendientes del pedido ${N(m[1])}`],
  [/^PUT \/deposito\/orders\/(\d+)\/pendiente\/(\w+)$/, (m) => `Movió lo pendiente del pedido ${N(m[1])} (${m[2]})`],
  [/^PUT \/deposito\/orders\/(\d+)\/(?:asignar|desasignar)$/, (m) => `Cambió quién prepara el pedido ${N(m[1])}`],
  [/^(?:POST|PUT) \/deposito\/orders\/(\d+)\/picking(?:\/\w+)?$/, (m) => `Preparó el pedido ${N(m[1])} con la pistola`],
  [/^PUT \/deposito\/orders\/(?:prepare\/(\d+)|(\d+)\/prepare)$/, (m) => `Pasó a preparación el pedido ${N(m[1] ?? m[2])}`],
  [/^PUT \/deposito\/orders\/(?:close\/(\d+)|(\d+)\/close)$/, (m) => `Dejó listo para retirar el pedido ${N(m[1] ?? m[2])}`],
  [/^PUT \/deposito\/orders\/(?:reopen\/(\d+)|(\d+)\/reopen)$/, (m) => `Reabrió el pedido ${N(m[1] ?? m[2])}`],
  [/^PUT \/deposito\/orders\/(\d+)\/(\w+)$/, (m) => `Cambió el estado del pedido ${N(m[1])} (${m[2]})`],
  [/^DELETE \/deposito\/orders\/(\d+)$/, (m) => `Mandó a la papelera el pedido ${N(m[1])}`],
  [/^DELETE \/deposito\/orders\/(\d+)\/definitivo$/, (m) => `Borró definitivamente el pedido ${N(m[1])}`],
  [/^POST \/deposito\/orders\/(\d+)\/restaurar$/, (m) => `Sacó de la papelera el pedido ${N(m[1])}`],

  // Stock en el depósito
  [/^POST \/deposito\/devoluciones$/, () => "Cargó una devolución"],
  [/^POST \/deposito\/ingresos$/, () => "Cargó un ingreso de mercadería"],
  [/^POST \/deposito\/ingresos\/(\d+)\/factura$/, (m) => `Asoció la factura del ingreso ${m[1]} (sube el stock)`],
  [/^PUT \/deposito\/remanentes\/(\d+)$/, (m) => `Movió remanentes del insumo ${m[1]}`],
  [/^PUT \/deposito\/movimientos\/([^/]+)\/cargado$/, (m) => `Marcó como cargado en Flexxus el movimiento ${decodeURIComponent(m[1])}`],

  // Pedidos de supervisores y administrativos
  [/^POST \/orders$/, () => "Envió un pedido"],
  [/^PUT \/orders\/pending-approval\/(\d+)\/approve$/, (m) => `Aprobó el pedido ${N(m[1])}`],
  [/^PUT \/orders\/pending-approval\/(\d+)\/reject$/, (m) => `Rechazó el pedido ${N(m[1])}`],
  [/^POST \/orders\/returns$/, () => "Pidió una devolución"],
  [/^PUT \/orders\/returns\/(\d+)\/approve$/, (m) => `Aprobó la devolución ${m[1]} (sube el stock)`],
  [/^PUT \/orders\/returns\/(\d+)\/reject$/, (m) => `Rechazó la devolución ${m[1]}`],

  // Toma de inventario
  [/^POST \/deposito\/inventarios$/, () => "Abrió un inventario"],
  [/^PUT \/deposito\/inventarios\/(\d+)\/items\/(\d+)$/, (m) => `Cargó el conteo del insumo ${m[2]} (inventario #${m[1]})`],
  // Proveedores
  [/^POST \/deposito\/proveedores$/, () => "Dio de alta un proveedor"],
  [/^PUT \/deposito\/proveedores\/(\d+)$/, (m) => `Editó el proveedor #${m[1]}`],
  [/^POST \/deposito\/proveedores\/(\d+)\/notas$/, (m) => `Cargó una nota de crédito/débito del proveedor #${m[1]}`],
  [/^POST \/deposito\/ordenes-compra$/, () => "Creó una orden de compra"],
  [/^POST \/deposito\/ordenes-compra\/(\d+)\/anular$/, (m) => `Anuló la orden de compra #${m[1]}`],
  [/^POST \/deposito\/ordenes-compra\/(\d+)\/cerrar$/, (m) => `Cerró la orden de compra #${m[1]}`],
  [/^POST \/deposito\/proveedores\/(\d+)\/pagos$/, (m) => `Registró un pago al proveedor #${m[1]}`],
  [/^POST \/deposito\/proveedores\/(\d+)\/pagos\/(\d+)\/anular$/, (m) => `Anuló el pago #${m[2]} del proveedor #${m[1]}`],
  [/^POST \/deposito\/inventarios\/(\d+)\/cerrar$/, (m) => `Cerró el inventario #${m[1]} y ajustó las diferencias`],
  
  // Insumos
  [/^POST \/admin\/products\/(\d+)\/adjust-stock$/, (m) => `Ajustó el stock del insumo ${m[1]}`],
  [/^PATCH \/admin\/products\/(\d+)\/stock$/, (m) => `Cambió el stock del insumo ${m[1]}`],
  [/^PUT \/admin\/products\/(\d+)\/toggle-active$/, (m) => `Activó o desactivó el insumo ${m[1]}`],
  [/^PUT \/admin\/products\/(\d+)$/, (m) => `Editó el insumo ${m[1]}`],
  [/^POST \/admin\/products$/, () => "Creó un insumo"],
  [/^DELETE \/admin\/products\/(\d+)$/, (m) => `Borró el insumo ${m[1]}`],
  [/^POST \/admin\/products\/import$/, () => "Importó insumos desde Excel"],
  [/^POST \/admin\/flexxus\/stock\/(?:api|excel)\?(?:.*&)?aplicar=1/, () => "Aplicó el stock de Flexxus"],
  [/^POST \/admin\/flexxus\/stock\/(api|excel)/, (m) => `Comparó el stock con Flexxus (${m[1] === "api" ? "API" : "Excel"}), sin aplicar`],

  // Personas y servicios
  [/^POST \/admin\/employees$/, () => "Creó un usuario"],
  [/^PUT \/admin\/employees\/(\d+)$/, (m) => `Editó el usuario ${m[1]} (datos o roles)`],
  [/^DELETE \/admin\/employees\/(\d+)$/, (m) => `Dio de baja el usuario ${m[1]}`],
  [/^PUT \/admin\/service-budgets\/(\d+)$/, (m) => `Cambió el presupuesto del servicio ${m[1]}`],
  [/^POST \/admin\/services-create$/, () => "Creó un servicio"],
  [/^DELETE \/admin\/services\/(\d+)$/, (m) => `Borró el servicio ${m[1]}`],
  [/^PUT \/admin\/services\/(\d+)$/, (m) => `Editó el servicio ${m[1]}`],
  [/^(?:POST|DELETE) \/admin\/assignments/, () => "Cambió qué supervisor tiene cada servicio"],
];

/** Texto de una fila: { metodo, ruta, estado }. */
export function describirActividad({ metodo, ruta, estado }) {
  const ok = Number(estado) < 400;
  const clave = `${metodo} ${String(ruta || "")}`;
  for (const [patron, texto] of REGLAS) {
    const m = clave.split("?")[0].match(patron) || clave.match(patron);
    if (m) return texto(m, ok);
  }
  return clave.split("?")[0];
}
