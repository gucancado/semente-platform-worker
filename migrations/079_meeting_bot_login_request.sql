-- 079: re-login do bot de reuniões pedido pelo Painel tático.
--
-- O painel não alcança o host (/data/vexa-auth). O clique no alerta grava o PEDIDO
-- aqui; o cron do host (/data/vexa-auth/login-request.sh, a cada minuto) o atende
-- subindo o login-link.sh e devolve o link (tela de login do Chromium por noVNC,
-- túnel temporário da Cloudflare, senha no fragmento). O link vale enquanto
-- login_url_expires_at > now(); o login-link.sh limpa ao desmontar.

ALTER TABLE meeting_bot_session
  ADD COLUMN IF NOT EXISTS login_requested_at   TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS login_requested_by   TEXT,
  ADD COLUMN IF NOT EXISTS login_url            TEXT,
  ADD COLUMN IF NOT EXISTS login_url_expires_at TIMESTAMPTZ,
  -- Motivo de o host NÃO ter aberto o link (ex.: 'armed', 'tunnel'). Limpo a cada pedido.
  ADD COLUMN IF NOT EXISTS login_error          TEXT;
