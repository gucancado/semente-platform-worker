#!/bin/bash
# Valida o perfil recem-logado com a regra allow-list e arma a sentinela se passar.
# Uso: armar.sh [A|B]   (padrao A)
set -u
. "$(dirname "$0")/conta.sh" "${1:-A}"

echo "== 1. validando o perfil (allow-list: destino tem que ser myaccount.google.com) =="
docker cp "$B/patch/validate-session.mjs" $C:/tmp/v$SUF.mjs >/dev/null 2>&1
docker exec -e VEXA_LOCAL_PROFILE_DIR="$PERFIL_C" -e EXPECTED_EMAIL="$EMAIL" $C node /tmp/v$SUF.mjs </dev/null >/tmp/vout$SUF.txt 2>&1
RC=$?
docker exec $C rm -f /tmp/v$SUF.mjs </dev/null 2>/dev/null || true
OUT=$(tail -1 /tmp/vout$SUF.txt)
echo "RC=$RC"
echo "$OUT"

if [ $RC -ne 0 ]; then
  echo
  echo ">> NAO armando a sentinela — a validacao reprovou."
  exit 1
fi

echo
echo "== 2. armando a sentinela =="
date -u +"%Y-%m-%dT%H:%M:%SZ $EMAIL" > "$SENTINELA"
ls -la -d "$PERFIL"/.beeads-logged* | grep beeads-logged

echo
echo "== 3. rodando o check-session completo (fluxo real do cron) =="
bash "$B/check-session.sh" "$SLOT"
echo "exit=$?"

echo
echo "== 4. estado final =="
ls -la -d "$PERFIL"/.beeads-logged* | grep beeads-logged
tail -1 "$B/check-session.log"
