#!/bin/bash
# /data/vexa-auth/login-request.sh — cron a cada minuto.
#
# Atende dois pedidos de re-login gravados em meeting_bot_session.login_requested_at
# (worker, mig 079), da conta A (id 1) ou da reserva B (id 2): o clique no alerta "Bot
# de reunioes" do Painel tatico e a queda percebida pelo proprio bot
# (login_requested_by = 'auto:sessao-caiu', session-guard.mjs).
# O login-link.sh sobe a tela de login + tunel e ele mesmo grava o link no banco
# (login-url.sh set). No pedido automatico tambem avisa no WhatsApp do operador.
# Olha o pedido a cada 5s durante ~55s, para o painel nao esperar o minuto cheio.
D="$(dirname "$0")"
exec 9>"${LOGIN_REQUEST_LOCK:-/tmp/login-request.lock}"
flock -n 9 || exit 0
ts() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# Subshell: cada pedido carrega as variaveis da conta dele.
atender() (
  . "$D/conta.sh" "$1"; R="$2"; CAIU="Sessao da conta $SLOT (${EMAIL%@*}) caiu agora."
  echo "$(ts) [$SLOT] pedido de login ($R)"
  # 9>&-: tunel e vigia vivem ate 12h e, herdando o fd, segurariam a trava deste cron.
  URL=$("$B/login-link.sh" start "$SLOT" 2>>"$B/login-request.log" 9>&-); RC=$?
  if [ $RC -eq 0 ] && [ -n "$URL" ]; then
    # start novo grava o link sozinho; start que reaproveitou um link aberto, nao.
    if IFS='|' read -r U EXP _ _ < "$B/login-link$SUF.state" 2>/dev/null; then "$B/login-url.sh" "$SLOT" set "$U" "$EXP"; fi
    "$B/login-url.sh" "$SLOT" done
    echo "$(ts) [$SLOT] link aberto"
    [ "$R" = "auto:sessao-caiu" ] && avisar_login "$CAIU" "$URL"
  elif [ $RC -eq 2 ]; then
    "$B/login-url.sh" "$SLOT" done armed
    echo "$(ts) [$SLOT] sessao ja armada; nada aberto"
  else
    "$B/login-url.sh" "$SLOT" done tunnel
    echo "$(ts) [$SLOT] falhou ao abrir o link (rc=$RC)"
    [ "$R" = "auto:sessao-caiu" ] && avisar_login "$CAIU" ""
  fi
)

. "$D/conta.sh" A
END=$(( $(date +%s) + ${LOGIN_REQUEST_SECS:-55} ))
while [ "$(date +%s)" -lt "$END" ]; do
  PEDIDOS=$(docker exec -i $PG psql -U worker -d worker -At -F'|' -c "select case id when 1 then 'A' else 'B' end, coalesce(login_requested_by,'?') from meeting_bot_session where login_requested_at is not null order by id" </dev/null 2>/dev/null)
  while IFS='|' read -r -u 8 S R; do
    [ -n "$S" ] && atender "$S" "$R"
  done 8<<<"$PEDIDOS"
  sleep 5
done
