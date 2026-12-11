// Control previo del deploy: que el servidor no importe archivos o paquetes que
// no existen. Se corre sobre la copia preparada ANTES de cambiar de versión: si
// falla, la app sigue con la versión anterior sin caerse ni un segundo.
// (11/12/2026: un archivo renombrado a medias dejó la app 1 minuto caída.)
//
// Sigue los imports desde los puntos de arranque, así no se queja de archivos
// viejos que nadie usa. Uso: node check-imports.mjs <carpeta server>
import fs from "node:fs";
import path from "node:path";
import { isBuiltin } from "node:module";

const server = path.resolve(process.argv[2] ?? "server");
const ARRANQUES = ["src/index.js", "migrate_multiempresa.mjs"];
const deps = new Set(Object.keys(JSON.parse(fs.readFileSync(path.join(server, "package.json"), "utf8")).dependencies ?? {}));

const sinComentarios = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const PATRONES = [
  /(?:^|[\s;}])(?:import|export)\s[^;]*?\sfrom\s*["']([^"']+)["']/g, // import x from "y" (también en varias líneas)
  /(?:^|[\s;])import\s*["']([^"']+)["']/g,                          // import "y"
  /import\(\s*["']([^"']+)["']\s*\)/g,                               // await import("y")
];
// "@a/b/c" -> "@a/b"; "pdfkit/js/x" -> "pdfkit"
const paquete = (e) => e.split("/").slice(0, e.startsWith("@") ? 2 : 1).join("/");

const vistos = new Set();
const errores = [];
const pendientes = ARRANQUES.map((f) => path.join(server, f)).filter((f) => fs.existsSync(f));
if (pendientes.length === 0) errores.push("no se encontró ningún punto de arranque");

while (pendientes.length) {
  const archivo = pendientes.pop();
  if (vistos.has(archivo)) continue;
  vistos.add(archivo);
  const codigo = sinComentarios(fs.readFileSync(archivo, "utf8"));
  PATRONES.forEach((patron, i) => {
    const dinamico = i === 2;
    for (const [, esp] of codigo.matchAll(patron)) {
      const desde = path.relative(server, archivo).replace(/\\/g, "/");
      if (esp.startsWith(".")) {
        const destino = path.resolve(path.dirname(archivo), esp);
        if (!fs.existsSync(destino) || !fs.statSync(destino).isFile()) errores.push(`${desde}: no existe "${esp}"`);
        else if (/\.(m?js)$/.test(destino)) pendientes.push(destino);
      } else if (!dinamico && !isBuiltin(esp) && !deps.has(paquete(esp))) {
        // import("x") de un paquete suele ser opcional, con plan B en un catch (bcrypt -> bcryptjs).
        errores.push(`${desde}: el paquete "${paquete(esp)}" no está en dependencies`);
      }
    }
  });
}

if (errores.length) {
  console.error(`[check-imports] ${errores.length} problema(s):\n  ${errores.join("\n  ")}`);
  process.exit(1);
}
console.log(`[check-imports] OK: ${vistos.size} archivos revisados`);
