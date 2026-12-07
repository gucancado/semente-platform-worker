#!/bin/bash
# /data/vexa-auth/login-url.sh <A|B> set <url> <expira_epoch> | clear | done [erro]
#
# Espelha o link de login aberto pelo login-link.sh em meeting_bot_session (worker,
# mig 079), lido pelo Painel tatico. `done` marca o pedido do painel como atendido
# (com motivo opcional quando nao abriu). Nunca falha o chamador.
. "$(dirname "$0")/conta.sh" "${1:-}"; shift
q() { docker exec -i "$PG" psql -U worker -d worker -q -v ON_ERROR_STOP=1 -v id="$ID" "$@" >/dev/null 2>&1 || echo "login-url: falhou ($1)" >&2; }
case "${1:-}" in
set)
  q -v url="$2" -v exp="$3" <<'SQL'
UPDATE meeting_bot_session
   SET login_url = :'url', login_url_expires_at = to_timestamp(:'exp'::bigint),
       login_requested_at = NULL, login_error = NULL
 WHERE id = :id;
SQL
  ;;
clear)
  q <<'SQL'
UPDATE meeting_bot_session SET login_url = NULL, login_url_expires_at = NULL WHERE id = :id;
SQL
  ;;
done)
  q -v err="${2:-}" <<'SQL'
UPDATE meeting_bot_session
   SET login_requested_at = NULL, login_error = NULLIF(:'err', '')
 WHERE id = :id;
SQL
  ;;
*) echo "uso: $0 A|B set <url> <epoch>|clear|done [erro]" >&2 ;;
esac
exit 0
