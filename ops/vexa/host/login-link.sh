#!/bin/bash
# /data/vexa-auth/login-link.sh start|status|stop [A|B]   (padrao A)
#
# Login do bot de reunioes PELO CELULAR. Sobe o login numa tela virtual PROPRIA
# (:100 na A, :101 na B, retrato 720x1280) — separada da :99 dos bots, entao pode ficar aberto por
# horas sem atrapalhar reuniao — e expoe so essa tela por um tunel temporario da
# Cloudflare (URL aleatoria + senha do VNC embutida no link). Quando o login
# termina, arma a sessao (validacao + sentinela) e desmonta tudo. Se a janela
# expira, desmonta igual.
#
# Uso pelo check-session.sh: `URL=$(login-link.sh start)` e o link vai no WhatsApp.
# Todo processo em segundo plano redireciona stdin/stdout/stderr: um que herdasse o
# stdout prenderia o `$( )` do chamador ate morrer (12h) e o aviso nunca sairia.
set -u
. "$(dirname "$0")/conta.sh" "${2:-A}"
STATE=$B/login-link$SUF.state         # URL|expira_epoch|pid_tunel|pid_login
LOG=$B/login-run$SUF.log
TLOG=$B/login-link-tunnel$SUF.log
HOURS="${LOGIN_LINK_HOURS:-12}"
CF=$B/bin/cloudflared
VNCDIR=/tmp/vnc${DISP#:}
LOGINJS=/tmp/login$SUF.mjs

ts() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) [$SLOT]"; }
alive() { [ -n "${1:-}" ] && kill -0 "$1" 2>/dev/null; }

teardown() {
  if [ -f "$STATE" ]; then
    IFS='|' read -r _ _ PT PL < "$STATE"
    alive "$PT" && kill "$PT" 2>/dev/null
    alive "$PL" && kill "$PL" 2>/dev/null
  fi
  # Padroes ANCORADOS no inicio: sem o ^, `pkill -f 'Xvfb :100'` casa com o proprio
  # `sh -c` que o executa, mata a si mesmo e os processos seguintes sobrevivem.
  docker exec $C sh -c "for p in '^node $LOGINJS' '^sh -c (Xvfb $DISP|x11vnc -display $DISP|websockify .*$WSPORT)' '^/usr/bin/python3 /usr/bin/websockify .*$WSPORT' '^x11vnc -display $DISP' '^Xvfb $DISP'; do pkill -f \"\$p\"; done; true" </dev/null 2>/dev/null
  rm -f "$STATE"
  "$B/login-url.sh" "$SLOT" clear
}

case "${1:-}" in
status)
  if [ -f "$STATE" ]; then
    IFS='|' read -r URL EXP PT PL < "$STATE"
    if alive "$PT" && [ "$(date +%s)" -lt "$EXP" ]; then echo "$URL"; exit 0; fi
  fi
  exit 1
  ;;

stop)
  teardown; echo "$(ts) login-link desmontado"; exit 0
  ;;

start)
  # Link ja aberto e valido: devolve o mesmo (o aviso diario nao abre um segundo).
  if URL=$("$0" status "$SLOT"); then echo "$URL"; exit 0; fi
  teardown

  # login.mjs apaga a sentinela ao comecar: abrir com a sessao valida desarmaria o bot.
  # TEST=1: sobe tela + tunel sem o login (nao toca na sentinela) e sem vigia.
  if [ -f "$SENTINELA" ] && [ "${FORCE:-0}" != "1" ] && [ "${TEST:-0}" != "1" ]; then
    echo "sessao armada; nada a fazer (FORCE=1 para abrir mesmo assim)" >&2; exit 2
  fi

  PW=$(head -c 64 /dev/urandom | tr -dc 'A-Za-z0-9' | head -c 8)
  IP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' $C | awk '{print $1}')

  # Tela propria, em retrato pra caber no celular, com VNC de senha e noVNC na 6081.
  docker exec -d $C sh -c "Xvfb $DISP -screen 0 720x1280x24 -ac -noreset"
  sleep 2
  docker exec $C sh -c "mkdir -p $VNCDIR && x11vnc -storepasswd '$PW' $VNCDIR/passwd >/dev/null 2>&1"
  docker exec -d $C sh -c "x11vnc -display $DISP -forever -shared -localhost -rfbport $VNCPORT -rfbauth $VNCDIR/passwd -q"
  docker exec -d $C sh -c "websockify --web /usr/share/novnc $WSPORT localhost:$VNCPORT"
  sleep 2

  # Login na tela :100, com janela longa (nao disputa com os bots, que usam a :99).
  if [ "${TEST:-0}" = "1" ]; then
    docker exec -d $C sh -c "DISPLAY=$DISP xmessage -center 'teste do login-link'"
    sleep 900 </dev/null >/dev/null 2>&1 & PL=$!
  else
    docker cp $B/patch/login.mjs $C:$LOGINJS >/dev/null 2>&1
    # So na B: a A ja esta no perfil e o Google a reconhece sozinho.
    LOGIN_EMAIL=""; [ "$SLOT" = B ] && LOGIN_EMAIL=$EMAIL
    : > "$LOG"
    nohup docker exec -e DISPLAY=$DISP -e LOGIN_TIMEOUT_MIN=$((HOURS*60)) -e VEXA_LOCAL_PROFILE_DIR="$PERFIL_C" -e LOGIN_EMAIL="$LOGIN_EMAIL" $C node $LOGINJS </dev/null >>"$LOG" 2>&1 &
    PL=$!
  fi
  sleep 8
  # Toda janela do Chromium (o login abre mais de uma) vai pro formato retrato da tela.
  docker exec -e DISPLAY=$DISP $C sh -c 'for W in $(xdotool search --name Chromium 2>/dev/null); do xdotool windowmap $W windowmove $W 0 0 windowsize $W 720 1280; done' </dev/null >/dev/null 2>&1

  # Tunel temporario so pra tela de login.
  : > "$TLOG"
  nohup "$CF" tunnel --no-autoupdate --url "http://$IP:$WSPORT" </dev/null >>"$TLOG" 2>&1 &
  PT=$!
  HOST=""
  for _ in $(seq 1 30); do
    HOST=$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' "$TLOG" | head -1)
    [ -n "$HOST" ] && break; sleep 1
  done
  if [ -z "$HOST" ]; then echo "tunel nao subiu" >&2; teardown; exit 1; fi

  # Link curto (21/10): index.html de 1 linha leva para a tela com os parametros. A senha
  # vai depois do #, que o navegador nao envia ao servidor. O arquivo vive no container
  # (some no redeploy), por isso e regravado a cada start.
  docker exec -i $C sh -c 'cat > /usr/share/novnc/index.html' <<'HTML'
<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width"><script>location.replace("vnc.html?autoconnect=true&resize=scale&password="+encodeURIComponent(location.hash.slice(1)))</script>
HTML
  URL="$HOST/#$PW"
  EXP=$(( $(date +%s) + HOURS*3600 ))
  echo "$URL|$EXP|$PT|$PL" > "$STATE"
  "$B/login-url.sh" "$SLOT" set "$URL" "$EXP"

  # Vigia: espera o login terminar, arma a sessao e desmonta. Arma so sem coleta
  # ativa, porque a validacao sobe um browser na tela :99 dos bots.
  # `if`, nao `A || B &`: o & vale para a lista inteira, e o subshell dela herdaria o
  # stdout do `$( )` do chamador, prendendo o aviso ate o vigia terminar (12h).
  if [ "${TEST:-0}" != "1" ]; then
    nohup "$0" watch "$SLOT" </dev/null >>"$B/login-link.log" 2>&1 &
  fi
  echo "$URL"
  ;;

watch)
  IFS='|' read -r _ EXP _ PL < "$STATE"
  while alive "$PL" && [ "$(date +%s)" -lt "$EXP" ]; do sleep 10; done
  if grep -q 'confirmed logged in\|SUCCESS' "$LOG"; then
    for _ in $(seq 1 240); do
      A=$(docker exec -i $PG psql -U worker -d worker -At -c "select count(*) from collected_meetings where status in ('queued','collecting','stopping')" </dev/null 2>/dev/null)
      [ "$A" = "0" ] && break; sleep 30
    done
    if bash "$B/armar.sh" "$SLOT" >>"$B/login-link.log" 2>&1; then
      echo "$(ts) armado pelo login-link"
      "$B/bot-status.sh" "$SLOT" connected "re-armado pelo login-link"
      NOTIFY_TITULO="Bot de reunioes: conta $SLOT conectada" "$B/notify.sh" "Login de $EMAIL feito e sessao validada." || true
    else
      echo "$(ts) login concluido mas a validacao reprovou"
      "$B/bot-status.sh" "$SLOT" disconnected "login feito; validacao reprovou"
      NOTIFY_TITULO="$TITULO_LOGIN" "$B/notify.sh" "O login foi feito mas nao valeu: confira se entrou com $EMAIL. $(consequencia) Peca outro link no Painel tatico." || true
    fi
  else
    echo "$(ts) janela do login-link expirou sem login"
  fi
  teardown
  ;;

*)
  echo "uso: $0 start|status|stop [A|B]" >&2; exit 2
  ;;
esac
