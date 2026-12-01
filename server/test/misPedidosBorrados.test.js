// Lo que está en la papelera no se ve en Mis pedidos; lo rechazado sí, aunque
// rechazar también marque deleted_at.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = path.join(os.tmpdir(), `kz_misped_${Date.now()}.db`);
const origen = path.resolve(import.meta.dirname, "../Kazaro.db");
const hayBase = fs.existsSync(origen);
let db;
after(() => { try { db?.close(); } catch {} for (const e of ["", "-wal", "-shm"]) { try { fs.unlinkSync(tmp + e); } catch {} } });

test("Mis pedidos: sin los de la papelera, con los rechazados", { skip: !hayBase }, async () => {
  fs.copyFileSync(origen, tmp);
  process.env.DB_PATH = tmp;
  ({ db } = await import("../src/db.js"));
  const { default: router } = await import("../src/routes/orders.js");
  const alta = (status, borrado) => Number(db.prepare(
    "INSERT INTO Pedidos (EmpleadoID, Rol, Total, empresa_id, Status, deleted_at) VALUES (987654,'supervisor',0,1,?,?)",
  ).run(status, borrado).lastInsertRowid);
  const vivo = alta("open", null);
  alta("open", "2026-11-18 14:58:23");
  const rechazado = alta("rechazado", "2026-11-18 14:58:23");

  const capa = router.stack.find((l) => l.route?.path === "/mis-pedidos").route.stack.at(-1);
  let salida;
  const res = { json: (x) => { salida = x; }, status: () => res };
  await capa.handle({ user: { id: 987654, empresaId: 1 } }, res);
  assert.deepEqual(salida.map((p) => p.id), [rechazado, vivo]);
});
