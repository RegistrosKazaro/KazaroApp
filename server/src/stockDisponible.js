// Stock disponible (parte 5, como Flexxus): el stock real menos lo que ya está
// pedido y todavía no salió del depósito.
//
// Cuándo sale cada unidad (ver revision-deposito): un pedido de supervisor
// descuenta stock recién al retirarse (contabilizado_at), y lo pendiente al
// retirarse el pendiente. Entonces, por línea:
//   - pedido sin contabilizar: compromete toda la Cantidad;
//   - pedido ya contabilizado: compromete sólo lo pendiente.
// "Por confirmar" (revision_deposito) va aparte y NO se resta: en Pazar hay
// pedidos que quedan ahí para siempre y harían ver faltantes que no son.

const LINEAS = `
  SELECT i.ProductoID AS pid, p.PedidoID AS pedidoId, p.Status AS status, p.Fecha AS fecha, p.ServicioID AS servicioId,
         p.contabilizado_at IS NOT NULL AS contabilizado,
         CASE WHEN LOWER(COALESCE(p.Status,'')) = 'revision_deposito' THEN 0
              WHEN p.contabilizado_at IS NULL THEN COALESCE(i.Cantidad,0)
              ELSE COALESCE(i.cantidad_pendiente,0) END AS comprometido,
         CASE WHEN LOWER(COALESCE(p.Status,'')) = 'revision_deposito' THEN COALESCE(i.Cantidad,0) ELSE 0 END AS porConfirmar
    FROM PedidoItems i
    JOIN Pedidos p ON p.PedidoID = i.PedidoID
   WHERE p.deleted_at IS NULL AND p.empresa_id = @empresaId`;

/** Un renglón por insumo activo de la empresa. */
export function stockDisponible(db, { empresaId }) {
  return db.prepare(`
    SELECT x.ProductID AS productoId, x.Code AS codigo, x.ProductName AS nombre,
           COALESCE(x.Stock,0) AS stock,
           COALESCE(c.comprometido,0) AS comprometido,
           COALESCE(c.porConfirmar,0) AS porConfirmar,
           COALESCE(c.pedidos,0) AS pedidos
      FROM Productos x
      LEFT JOIN (
        SELECT pid, SUM(comprometido) AS comprometido, SUM(porConfirmar) AS porConfirmar,
               COUNT(DISTINCT CASE WHEN comprometido > 0 OR porConfirmar > 0 THEN pedidoId END) AS pedidos
          FROM (${LINEAS}) GROUP BY pid
      ) c ON c.pid = x.ProductID
     WHERE x.empresa_id = @empresaId AND COALESCE(x.is_active,1) = 1
     ORDER BY x.ProductName`).all({ empresaId }).map((r) => ({
    ...r,
    disponible: r.stock - r.comprometido,
    // Stock sembrado para que nada frenara los pedidos (uniformes): el número no es real.
    dudoso: r.stock >= 10000,
  }));
}

/** Los pedidos que comprometen un insumo, para ver de dónde sale el número. */
export function pedidosDeInsumo(db, { empresaId, productoId }) {
  return db.prepare(`
    SELECT pedidoId, status, fecha, servicioId, MAX(contabilizado) AS contabilizado, SUM(comprometido) AS comprometido, SUM(porConfirmar) AS porConfirmar
      FROM (${LINEAS} AND i.ProductoID = @productoId)
     GROUP BY pedidoId HAVING SUM(comprometido) > 0 OR SUM(porConfirmar) > 0
     ORDER BY fecha`).all({ empresaId, productoId: Number(productoId) });
}
