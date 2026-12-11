#!/usr/bin/env bash
# Deploy sin dejar la app caída. Lo corre .github/workflows/deploy.yml.
#
# Antes se hacía "npm ci" en la carpeta de la app funcionando: borraba y
# reinstalaba las dependencias, y un reinicio en ese momento la dejaba caída.
# Ahora se prepara todo aparte, se cambia al final y, si la app no responde,
# vuelve sola a la versión anterior.
#
# Uso: deploy.sh <commit a publicar>
set -euo pipefail

APP=${APP:-/home/ec2-user/apps/KazaroApp}
STAGE=${STAGE:-/home/ec2-user/deploy-stage}
WEB=${WEB:-/var/www/insumos}
DB=${DB:-/home/ec2-user/data/kazaro/Kazaro.db}
SALUD=${SALUD:-http://127.0.0.1:4000/_health}
ESPERA=${ESPERA:-2}

decir() { echo "[deploy] $*"; }

# Las dependencias se compilan para esta máquina: se prueban antes de usarlas.
deps_sanas() {
  (cd "$1" && node -e '
    for (const d of Object.keys(require("./package.json").dependencies)) require("fs").accessSync("node_modules/" + d + "/package.json");
    new (require("better-sqlite3"))(":memory:").close(); require("argon2");') >/dev/null 2>&1
}

# La app está bien si responde tres veces seguidas: así no pasa por buena una
# que arranca y se cae.
esta_sana() {
  local seguidas=0 i
  for ((i = 0; i < 30; i++)); do
    if curl -fsS -m 5 -o /dev/null "$SALUD" 2>/dev/null; then
      seguidas=$((seguidas + 1))
      [ "$seguidas" -ge 3 ] && return 0
    else
      seguidas=0
    fi
    sleep "$ESPERA"
  done
  return 1
}

volver_atras() {
  trap - EXIT
  set +e
  decir "FALLÓ. Vuelvo a la versión anterior ($ANTERIOR)."
  if [ "$DEPS_CAMBIADAS" = 1 ] && [ -d "$APP/server/node_modules.anterior" ]; then
    rm -rf "$APP/server/node_modules.fallida"
    [ -d "$APP/server/node_modules" ] && mv "$APP/server/node_modules" "$APP/server/node_modules.fallida"
    mv "$APP/server/node_modules.anterior" "$APP/server/node_modules"
  fi
  git -C "$APP" reset -q --hard "$ANTERIOR"
  pm2 restart kazaro-server --update-env >/dev/null
  if esta_sana; then
    decir "La versión anterior está funcionando. No se publicó nada."
  else
    decir "ATENCIÓN: la versión anterior tampoco responde. Hay que entrar al servidor."
  fi
  rm -rf "$APP/server/node_modules.fallida"
  exit 1
}

main() {
  # Si se corta la conexión con GitHub, que salga por EXIT y no a mitad de camino.
  trap 'exit 1' INT TERM HUP
  trap '' PIPE

  # Dos deploys a la vez se pisarían: el segundo espera.
  exec 9>"$STAGE.lock"
  flock -w 600 9

  DESTINO=$(git -C "$APP" rev-parse "$1^{commit}")
  ANTERIOR=$(git -C "$APP" rev-parse HEAD)
  DEPS_CAMBIADAS=0

  # ---- 1. Preparar todo aparte: si algo falla acá, la app ni se entera ----
  decir "Preparando $DESTINO"
  git -C "$APP" worktree prune
  if [ -e "$STAGE/.git" ]; then
    git -C "$STAGE" checkout -q --force --detach "$DESTINO"
  else
    git -C "$APP" worktree add --force --detach "$STAGE" "$DESTINO" >/dev/null
  fi

  # Que el servidor nuevo no importe archivos o paquetes que no existen. Si falla,
  # se corta acá: todavía no se cambió nada y la app sigue con la versión anterior.
  # (Un commit viejo, sin este control, se publica como antes.)
  if [ -f "$STAGE/scripts/check-imports.mjs" ]; then
    node "$STAGE/scripts/check-imports.mjs" "$STAGE/server" || { decir "No se publica: el servidor nuevo no arrancaría. La app sigue con la versión anterior."; exit 1; }
  fi

  # Estos archivos viven sólo en el servidor y el build los necesita.
  local f
  for f in .env .env.production; do
    if [ -f "$APP/client/$f" ]; then cp -p "$APP/client/$f" "$STAGE/client/$f"; else rm -f "$STAGE/client/$f"; fi
  done

  local lock
  lock=$(sha256sum <"$STAGE/client/package-lock.json")
  if [ "$(cat "$STAGE/client/node_modules/.lock-instalado" 2>/dev/null || true)" != "$lock" ]; then
    decir "Instalando dependencias de las pantallas"
    (cd "$STAGE/client" && npm ci)
    echo "$lock" >"$STAGE/client/node_modules/.lock-instalado"
  fi
  (cd "$STAGE/client" && rm -rf dist && VITE_API_URL=/api npm run build)
  [ -s "$STAGE/client/dist/index.html" ]

  # Las del servidor se reinstalan sólo si cambiaron o si están rotas.
  if ! cmp -s "$STAGE/server/package-lock.json" "$APP/server/package-lock.json" || ! deps_sanas "$APP/server"; then
    decir "Instalando dependencias del servidor"
    (cd "$STAGE/server" && npm ci)
    deps_sanas "$STAGE/server"
    DEPS_CAMBIADAS=1
  fi

  # ---- 2. Cambiar: desde acá, cualquier error vuelve a la versión anterior ----
  trap volver_atras EXIT
  decir "Cambiando a la versión nueva"
  if [ "$DEPS_CAMBIADAS" = 1 ]; then
    rm -rf "$APP/server/node_modules.anterior"
    if [ -d "$APP/server/node_modules" ]; then mv "$APP/server/node_modules" "$APP/server/node_modules.anterior"; fi
    mv "$STAGE/server/node_modules" "$APP/server/node_modules"
  fi
  git -C "$APP" reset -q --hard "$DESTINO"
  (cd "$APP/server" && DB_PATH="$DB" node migrate_multiempresa.mjs)
  pm2 restart kazaro-server --update-env >/dev/null
  if ! esta_sana; then
    decir "La versión nueva no responde"
    exit 1
  fi
  trap - EXIT
  rm -rf "$APP/server/node_modules.anterior"

  # ---- 3. Publicar las pantallas, con el servidor nuevo ya funcionando ----
  sudo rsync -a --delete "$STAGE/client/dist/" "$WEB/"
  sudo chown -R nginx:nginx "$WEB"
  sudo chmod -R 755 "$WEB"
  if sudo nginx -t; then sudo systemctl reload nginx || true; fi
  decir "Listo: $DESTINO publicado."
}

# En una función y con exit: bash la lee entera antes de que git cambie este archivo.
main "$@"
exit
