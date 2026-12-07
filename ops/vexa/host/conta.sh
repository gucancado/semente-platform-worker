#!/bin/bash
# /data/vexa-auth/conta.sh — `. conta.sh A|B` define as variaveis de uma conta do bot.
#
# A = principal, B = reserva (07/12/2026). O bot usa a A; sem a sentinela dela usa a B;
# sem nenhuma, entra como convidado (vexa-bot-launch). O perfil B mora dentro do volume
# da A, numa pasta com "Cache" no nome de proposito: ver o cabecalho do vexa-bot-launch.
# Cada conta tem tela, portas e arquivos proprios: os dois logins podem ficar abertos juntos.
B="${BEEADS_AUTH_DIR:-/data/vexa-auth}"
C=vexa-lite-db4cz0wg9q6un8zfjuf01fsu
PG=pk9cd9btzneqmy5l6rglm4k4
PERFIL_B=contaB-Cache/profile
case "${1:-A}" in
A) SLOT=A; OUTRA=B; ID=1; EMAIL=configuracoes@beeads.com.br; SUF=""
   PERFIL=$B/profile; PERFIL_C=/opt/vexa-profile; PERFIL_OUTRA=$B/profile/$PERFIL_B
   DISP=:100; VNCPORT=5901; WSPORT=6081 ;;
B) SLOT=B; OUTRA=A; ID=2; EMAIL=saldo@beeads.com.br; SUF="-b"
   PERFIL=$B/profile/$PERFIL_B; PERFIL_C=/opt/vexa-profile/$PERFIL_B; PERFIL_OUTRA=$B/profile
   DISP=:101; VNCPORT=5902; WSPORT=6082 ;;
*) echo "conta invalida: $1 (use A ou B)" >&2; exit 2 ;;
esac
SENTINELA=$PERFIL/.beeads-logged-in
TITULO_LOGIN="Refazer login do bot de reunioes (conta $SLOT)"

# O que a queda desta conta significa agora. Curto: o /ops-notify corta cada item em 220
# caracteres, e o link de login (que vem antes) ja usa uns 95.
consequencia() {
  if [ -f "$PERFIL_OUTRA/.beeads-logged-in" ]; then echo "As reunioes seguem pela conta $OUTRA."
  else echo "ADMITA o 'BeeAds Notetaker' no Meet, senao nao grava."; fi
}

# avisar_login "<o que houve>" "<link ou vazio>"
avisar_login() {
  local MSG="$1 $(consequencia)"
  if [ -n "$2" ]; then MSG="Login pelo celular (12h): $2 - $MSG"
  else MSG="$MSG O link de login nao abriu: use o Painel tatico."; fi
  NOTIFY_TITULO="$TITULO_LOGIN" "$B/notify.sh" "$MSG" || echo "  aviso whatsapp: FALHOU"
}
