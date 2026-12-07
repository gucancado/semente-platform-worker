#!/bin/bash
# /data/vexa-auth/bot-status.sh <A|B> <connected|disconnected> [detalhe]
#
# Grava o estado da sessao Google do bot em meeting_bot_session (worker, mig 075),
# lido pelo Painel tatico. Nunca falha o chamador: painel desatualizado nao pode
# impedir o guard de avisar no WhatsApp.
# O SQL vai por stdin porque psql -c nao interpola variaveis (:'detail').
. "$(dirname "$0")/conta.sh" "${1:-}"; shift
case "${1:-}" in connected|disconnected) ;; *) echo "uso: $0 A|B connected|disconnected [detalhe]" >&2; exit 0 ;; esac
docker exec -i "$PG" psql -U worker -d worker -q -v ON_ERROR_STOP=1 \
  -v id="$ID" -v state="$1" -v detail="${2:-}" >/dev/null 2>&1 <<'SQL' || echo "bot-status: falhou ao gravar $1" >&2
UPDATE meeting_bot_session
   SET since = CASE WHEN state = :'state' THEN since ELSE NOW() END,
       state = :'state',
       checked_at = NOW(),
       detail = left(:'detail', 300)
 WHERE id = :id;
SQL
exit 0
