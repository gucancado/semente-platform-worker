#!/bin/bash
# /data/vexa-auth/login-request.sh — cron a cada minuto.
#
# Atende dois pedidos de re-login gravados em meeting_bot_session.login_requested_at
# (worker, mig 079): o clique no alerta "Bot de reunioes" do Painel tatico e a queda
# percebida pelo proprio bot (login_requested_by = 'auto:sessao-caiu', session-guard.mjs).
# O login-link.sh sobe a tela de login + tunel e ele mesmo grava o link no banco
# (login-url.sh set). No pedido automatico tambem avisa no WhatsApp do operador.
# Olha o pedido a cada 5s durante ~55s, para o painel nao esperar o minuto cheio.
B="${BEEADS_AUTH_DIR:-/data/vexa-auth}"
PG=pk9cd9btzneqmy5l6rglm4k4
exec 9>"${LOGIN_REQUEST_LOCK:-/tmp/login-request.lock}"
flock -n 9 || exit 0
ts() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# Link PRIMEIRO: o /ops-notify junta avisos em lote e corta cada item em 220 chars.
avisar_queda() {
  local MSG="Sessao Google do bot de reunioes CAIU agora. Ate o login ser refeito, ADMITA o 'BeeAds Notetaker' no Meet, senao a reuniao nao e gravada."
  if [ -n "$1" ]; then MSG="Login pelo celular (12h): $1 - $MSG"
  else MSG="$MSG O link de login nao abriu: clique em 'Bot de reunioes' no Painel tatico."; fi
  NOTIFY_TITULO="Refazer login do bot de reunioes" "$B/notify.sh" "$MSG" || echo "  aviso whatsapp: FALHOU"
}

END=$(( $(date +%s) + ${LOGIN_REQUEST_SECS:-55} ))
while [ "$(date +%s)" -lt "$END" ]; do
  R=$(docker exec -i $PG psql -U worker -d worker -At -c "select coalesce(login_requested_by,'?') from meeting_bot_session where id=1 and login_requested_at is not null" </dev/null 2>/dev/null)
  if [ -n "$R" ]; then
    echo "$(ts) pedido de login ($R)"
    # 9>&-: tunel e vigia vivem ate 12h e, herdando o fd, segurariam a trava deste cron.
    URL=$("$B/login-link.sh" start 2>>"$B/login-request.log" 9>&-); RC=$?
    if [ $RC -eq 0 ] && [ -n "$URL" ]; then
      # start novo grava o link sozinho; start que reaproveitou um link aberto, nao.
      if IFS='|' read -r U EXP _ _ < "$B/login-link.state" 2>/dev/null; then "$B/login-url.sh" set "$U" "$EXP"; fi
      "$B/login-url.sh" done
      echo "$(ts) link aberto"
      [ "$R" = "auto:sessao-caiu" ] && avisar_queda "$URL"
    elif [ $RC -eq 2 ]; then
      "$B/login-url.sh" done armed
      echo "$(ts) sessao ja armada; nada aberto"
    else
      "$B/login-url.sh" done tunnel
      echo "$(ts) falhou ao abrir o link (rc=$RC)"
      [ "$R" = "auto:sessao-caiu" ] && avisar_queda ""
    fi
  fi
  sleep 5
done
