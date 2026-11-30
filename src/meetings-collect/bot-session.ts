// src/meetings-collect/bot-session.ts
// Estado da sessão Google do bot de reuniões (mig 075). Escrito pelos scripts do
// host (/data/vexa-auth), lido aqui para o Painel tático. Desde a mig 079 o painel
// também PEDE um re-login (requestBotLogin): o cron do host atende e grava o link.
import type { Pool } from 'pg';

export type BotSessionLogin = {
  /** Link da tela de login (noVNC por túnel temporário), só enquanto válido. */
  url: string | null;
  expiresAt: string | null;
  /** Pedido feito e ainda não atendido pelo host. */
  requestedAt: string | null;
  /** Por que o host não abriu o link no último pedido. */
  error: string | null;
};

export type BotSession = {
  account: string;
  status: 'connected' | 'disconnected' | 'unknown';
  since: string | null;
  checkedAt: string | null;
  login: BotSessionLogin;
};

const iso = (v: unknown): string | null => (v ? new Date(v as any).toISOString() : null);

const SELECT = `SELECT account, state, since, checked_at,
       CASE WHEN login_url_expires_at > NOW() THEN login_url END AS login_url,
       CASE WHEN login_url_expires_at > NOW() THEN login_url_expires_at END AS login_url_expires_at,
       login_requested_at, login_error
  FROM meeting_bot_session WHERE id = 1`;

function toSession(r: any): BotSession {
  if (!r) {
    return {
      account: 'configuracoes@beeads.com.br', status: 'unknown', since: null, checkedAt: null,
      login: { url: null, expiresAt: null, requestedAt: null, error: null },
    };
  }
  return {
    account: String(r.account),
    status: r.state,
    since: iso(r.since),
    checkedAt: iso(r.checked_at),
    login: {
      url: r.login_url ?? null,
      expiresAt: iso(r.login_url_expires_at),
      requestedAt: iso(r.login_requested_at),
      error: r.login_error ?? null,
    },
  };
}

export async function getBotSession(pool: Pool): Promise<BotSession> {
  const { rows } = await pool.query(SELECT);
  return toSession(rows[0]);
}

/**
 * Pede ao host que abra a tela de login. Link ainda válido = nada a pedir (o host
 * devolveria o mesmo). Pedido repetido só renova o carimbo.
 */
export async function requestBotLogin(pool: Pool, actingUser: string): Promise<BotSession> {
  await pool.query(
    `UPDATE meeting_bot_session
        SET login_requested_at = NOW(), login_requested_by = left($1, 200), login_error = NULL
      WHERE id = 1 AND NOT (login_url IS NOT NULL AND login_url_expires_at > NOW())`,
    [actingUser],
  );
  return getBotSession(pool);
}
