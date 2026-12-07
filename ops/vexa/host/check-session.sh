#!/bin/bash
# Check periodico das sessoes Google do bot de reunioes.
# Uso: check-session.sh [A|B]   (sem argumento, como no cron: as duas, uma de cada vez)
#
# Por que existe: o modo autenticado depende de uma sessao Google que PODE cair
# (re-verificacao do Google, senha trocada, revogacao). Sem check, a queda so
# apareceria como reuniao nao coletada dias depois — o sintoma antigo, de volta.
#
# O que faz na queda: REMOVE a sentinela (o bot volta a entrar como convidado, que
# e o comportamento original, em vez de entrar "autenticado" sem sessao e falhar
# sempre) e avisa no WhatsApp do operador. Refazer o login por VNC re-arma.
#
# 22/08/2026 — duas correcoes depois do incidente em que a sessao caiu (21/08) e
# este script reportou OK por dois dias seguidos:
#   1. RC do validate era medido com `OUT=$(... | tail -1); RC=$?`, que captura o
#      exit do TAIL (sempre 0), nunca o do node. O guard NUNCA dispararia, mesmo
#      com o validate retornando 1 corretamente. Agora a saida vai pra arquivo e o
#      RC medido e o do proprio `docker exec`.
#   2. Sem sentinela o script saia calado. Modo guest depende de alguem clicar em
#      Admitir (historico: ~20% de coleta), entao ficar meses nele em silencio e um
#      buraco. Agora avisa 1x por dia ate o login ser refeito.
set -u
if [ $# -eq 0 ]; then bash "$0" A; RA=$?; bash "$0" B; RB=$?; exit $(( RA | RB )); fi
. "$(dirname "$0")/conta.sh" "$1"
AVISO_GUEST=$B/last-guest-warning$SUF.txt
ts() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) [$SLOT]"; }

# 21/10/2026: o aviso de modo convidado vem ANTES do guard de coleta ativa. Ele nao usa
# o display :99 (o login-link abre na :100) e, atras do guard, 3 dias de "SKIP - coleta
# ativa" as 08:00 BRT calaram o link de login (19-21/10). So a validacao fica atras.
if [ ! -f "$SENTINELA" ]; then
  # Modo guest ativo. Nao e erro — e a contingencia — mas nao pode ser silencioso.
  HOJE=$(date -u +%Y-%m-%d)
  ULTIMO=$(cat "$AVISO_GUEST" 2>/dev/null || echo "")
  echo "$(ts) GUEST — sem sentinela (login por refazer)"
  "$B/bot-status.sh" "$SLOT" disconnected "sem sentinela"
  if [ "$ULTIMO" != "$HOJE" ]; then
    echo "$HOJE" > "$AVISO_GUEST"
    LINK=$("$B/login-link.sh" start "$SLOT" 2>/dev/null) || LINK=""
    avisar_login "Conta $SLOT (${EMAIL%@*}) segue sem login." "$LINK"
  fi
  exit 0
fi

# Guard: nunca subir browser no display :99 durante uma coleta (o bot ativo usa o mesmo display).
ATIVAS=$(docker exec -i $PG psql -U worker -d worker -t -A \
  -c "select count(*) from collected_meetings where status in ('queued','collecting','stopping')" \
  </dev/null 2>/dev/null || echo erro)
if [ "$ATIVAS" != "0" ]; then
  echo "$(ts) SKIP — coleta ativa ($ATIVAS)"
  exit 0
fi

docker cp "$B/patch/validate-session.mjs" $C:/tmp/validate-session$SUF.mjs >/dev/null 2>&1
# A saida vai pra arquivo de proposito: com pipe, o RC seria o do tail (ver cabecalho).
OUTFILE=$(mktemp)
docker exec -e VEXA_LOCAL_PROFILE_DIR="$PERFIL_C" -e EXPECTED_EMAIL="$EMAIL" $C node /tmp/validate-session$SUF.mjs </dev/null >"$OUTFILE" 2>&1
RC=$?
OUT=$(tail -1 "$OUTFILE"); rm -f "$OUTFILE"
docker exec $C rm -f /tmp/validate-session$SUF.mjs </dev/null 2>/dev/null || true

if [ $RC -eq 0 ]; then
  echo "$(ts) OK — $OUT"
  "$B/bot-status.sh" "$SLOT" connected "$OUT"
  echo "$(ts) $OUT" > "$B/last-ok$SUF.txt"
  rm -f "$AVISO_GUEST"
  exit 0
fi

echo "$(ts) FALHOU — $OUT"
mv -f "$SENTINELA" "$SENTINELA.expirada" 2>/dev/null || rm -f "$SENTINELA"
echo "$(ts) sentinela removida. $(consequencia)"
"$B/bot-status.sh" "$SLOT" disconnected "${OUT:0:160}"

# Aviso no WhatsApp do operador pelo numero Cloud (POST /ops-notify — ver notify.sh).
LINK=$("$B/login-link.sh" start "$SLOT" 2>/dev/null) || LINK=""
avisar_login "Sessao da conta $SLOT (${EMAIL%@*}) caiu." "$LINK"
exit 1
