/**
 * src/weekly-report/db.ts — acesso a dados do relatório semanal por WhatsApp.
 * `claimDelivery` é um lease atômico (sending_until): quem o ganha envia o que falta;
 * outro toque com o lease vivo é 'duplicate'. O que já foi entregue fica em
 * sent_workspace_ids, gravado mensagem a mensagem.
 */
import type { Pool } from 'pg';

export type WeeklyReportRow = {
  workspace_id: string;
  week_start: string; // YYYY-MM-DD
  status: 'ok' | 'failed';
  client_name: string | null;
  message_text: string | null;
  checks: unknown;
  sources: unknown;
  provider: string | null;
  model: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  cost_usd: number | null;
  error: string | null;
  generated_at: Date;
};

export type WeeklyReportInput = {
  workspaceId: string;
  weekStart: string;
  status: 'ok' | 'failed';
  clientName: string | null;
  messageText: string | null;
  checks: unknown;
  sources: unknown;
  provider: string | null;
  model: string | null;
  tokensIn: number | null;
  tokensOut: number | null;
  costUsd: number | null;
  error: string | null;
};

export type WeeklyReportDeliveryRow = {
  phone: string;
  week_start: string;
  invite_wamid: string | null;
  invite_sent_at: Date | null;
  invite_error: string | null;
  clicked_at: Date | null;
  sent_at: Date | null;
  sent_count: number | null;
  error: string | null;
  invite_attempts: number;
  sent_workspace_ids: string[];
  sending_until: Date | null;
};

/** Duração do lease de envio: um toque durante o envio em curso é 'duplicate'. */
export const SEND_LEASE_MINUTES = 5;

/** Tentativas de convite por telefone por semana; depois disso o poller desiste. */
export const MAX_INVITE_ATTEMPTS = 3;

const REPORT_COLS = `workspace_id, to_char(week_start, 'YYYY-MM-DD') AS week_start, status, client_name,
  message_text, checks, sources, provider, model, tokens_in, tokens_out, cost_usd, error, generated_at`;

type RawReport = Omit<WeeklyReportRow, 'cost_usd'> & { cost_usd: string | null };
const mapReport = (r: RawReport): WeeklyReportRow => ({
  ...r,
  cost_usd: r.cost_usd == null ? null : Number(r.cost_usd),
});

export async function upsertWeeklyReport(pool: Pool, row: WeeklyReportInput): Promise<void> {
  await pool.query(
    `/* wr:upsert */ INSERT INTO weekly_reports
       (workspace_id, week_start, status, client_name, message_text, checks, sources,
        provider, model, tokens_in, tokens_out, cost_usd, error, generated_at)
     VALUES ($1, $2::date, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11, $12, $13, now())
     ON CONFLICT (workspace_id, week_start) DO UPDATE SET
       status = EXCLUDED.status, client_name = EXCLUDED.client_name,
       message_text = EXCLUDED.message_text, checks = EXCLUDED.checks, sources = EXCLUDED.sources,
       provider = EXCLUDED.provider, model = EXCLUDED.model, tokens_in = EXCLUDED.tokens_in,
       tokens_out = EXCLUDED.tokens_out, cost_usd = EXCLUDED.cost_usd, error = EXCLUDED.error,
       generated_at = now()`,
    [
      row.workspaceId, row.weekStart, row.status, row.clientName, row.messageText,
      JSON.stringify(row.checks ?? []), row.sources == null ? null : JSON.stringify(row.sources),
      row.provider, row.model, row.tokensIn, row.tokensOut, row.costUsd, row.error,
    ],
  );
}

export async function listReportsForWeek(
  pool: Pool,
  weekStart: string,
  workspaceIds: string[],
): Promise<WeeklyReportRow[]> {
  if (workspaceIds.length === 0) return [];
  const { rows } = await pool.query<RawReport>(
    `/* wr:list */ SELECT ${REPORT_COLS} FROM weekly_reports
      WHERE week_start = $1::date AND workspace_id = ANY($2::text[])
      ORDER BY client_name NULLS LAST, workspace_id`,
    [weekStart, workspaceIds],
  );
  return rows.map(mapReport);
}

export async function latestReport(pool: Pool, workspaceId: string): Promise<WeeklyReportRow | null> {
  const { rows } = await pool.query<RawReport>(
    `/* wr:latest */ SELECT ${REPORT_COLS} FROM weekly_reports
      WHERE workspace_id = $1 ORDER BY week_start DESC LIMIT 1`,
    [workspaceId],
  );
  return rows[0] ? mapReport(rows[0]) : null;
}

/** Semana mais recente com ao menos um relatório `ok` (YYYY-MM-DD) ou null. */
export async function latestReadyWeek(pool: Pool): Promise<string | null> {
  const { rows } = await pool.query<{ w: string | null }>(
    `/* wr:ready-week */ SELECT to_char(max(week_start), 'YYYY-MM-DD') AS w
       FROM weekly_reports WHERE status = 'ok'`,
  );
  return rows[0]?.w ?? null;
}

/** Cria a linha de entrega da semana se ainda não existe (o poller chama antes de convidar). */
export async function ensureDelivery(pool: Pool, phone: string, weekStart: string): Promise<void> {
  await pool.query(
    `/* wr:ensure */ INSERT INTO weekly_report_deliveries (phone, week_start)
     VALUES ($1, $2::date) ON CONFLICT (phone, week_start) DO NOTHING`,
    [phone, weekStart],
  );
}

export async function getDelivery(
  pool: Pool,
  phone: string,
  weekStart: string,
): Promise<WeeklyReportDeliveryRow | null> {
  const { rows } = await pool.query<WeeklyReportDeliveryRow>(
    `/* wr:get-delivery */ SELECT phone, to_char(week_start, 'YYYY-MM-DD') AS week_start, invite_wamid,
            invite_sent_at, invite_error, clicked_at, sent_at, sent_count, error, invite_attempts,
            sent_workspace_ids, sending_until
       FROM weekly_report_deliveries WHERE phone = $1 AND week_start = $2::date`,
    [phone, weekStart],
  );
  return rows[0] ?? null;
}

/** O telefone já tem alguma linha de entrega (de qualquer semana) — prova de que é destinatário. */
export async function hasAnyDelivery(pool: Pool, phone: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `/* wr:any-delivery */ SELECT 1 FROM weekly_report_deliveries WHERE phone = $1 LIMIT 1`,
    [phone],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Lease atômico do envio. Devolve os workspaces já entregues nesta semana, ou
 * null se outro envio está em curso (lease vivo) ou a linha não existe.
 */
export async function claimDelivery(pool: Pool, phone: string, weekStart: string): Promise<string[] | null> {
  const { rows } = await pool.query<{ sent_workspace_ids: string[] }>(
    `/* wr:claim */ UPDATE weekly_report_deliveries
        SET sending_until = now() + make_interval(mins => $3), clicked_at = coalesce(clicked_at, now())
      WHERE phone = $1 AND week_start = $2::date AND (sending_until IS NULL OR sending_until < now())
      RETURNING sent_workspace_ids`,
    [phone, weekStart, SEND_LEASE_MINUTES],
  );
  return rows[0] ? rows[0].sent_workspace_ids : null;
}

/** Marca um workspace como entregue (logo após a mensagem dele sair). */
export async function markWorkspaceSent(pool: Pool, phone: string, weekStart: string, workspaceId: string): Promise<void> {
  await pool.query(
    `/* wr:mark-sent */ UPDATE weekly_report_deliveries
        SET sent_workspace_ids = CASE WHEN $3 = ANY(sent_workspace_ids) THEN sent_workspace_ids
                                      ELSE array_append(sent_workspace_ids, $3) END,
            sent_at = now()
      WHERE phone = $1 AND week_start = $2::date`,
    [phone, weekStart, workspaceId],
  );
}

/**
 * Registra o convite: com erro, invite_sent_at fica nulo e o telefone segue
 * pendente até MAX_INVITE_ATTEMPTS tentativas na semana.
 */
export async function recordInvite(
  pool: Pool,
  phone: string,
  weekStart: string,
  wamid: string | null,
  error: string | null,
): Promise<void> {
  await pool.query(
    `/* wr:invite */ UPDATE weekly_report_deliveries
        SET invite_wamid = $3, invite_error = $4::text, invite_attempts = invite_attempts + 1,
            invite_sent_at = CASE WHEN $4::text IS NULL THEN now() ELSE NULL END
      WHERE phone = $1 AND week_start = $2::date`,
    [phone, weekStart, wamid, error],
  );
}

/**
 * Fim do envio: solta o lease, soma as mensagens enviadas e grava o erro (ou limpa).
 * sent_at = hora do último envio com sucesso (não muda se nada saiu).
 */
export async function recordSent(
  pool: Pool,
  phone: string,
  weekStart: string,
  count: number,
  error: string | null,
): Promise<void> {
  await pool.query(
    `/* wr:sent */ UPDATE weekly_report_deliveries
        SET sending_until = NULL,
            sent_at = CASE WHEN $3 > 0 THEN now() ELSE sent_at END,
            sent_count = coalesce(sent_count, 0) + $3, error = $4::text
      WHERE phone = $1 AND week_start = $2::date`,
    [phone, weekStart, count, error],
  );
}

/** Telefones com linha de entrega da semana ainda sem convite enviado (abaixo do teto de tentativas). */
export async function pendingInvites(pool: Pool, weekStart: string): Promise<string[]> {
  const { rows } = await pool.query<{ phone: string }>(
    `/* wr:pending */ SELECT phone FROM weekly_report_deliveries
      WHERE week_start = $1::date AND invite_sent_at IS NULL AND invite_attempts < $2
      ORDER BY phone`,
    [weekStart, MAX_INVITE_ATTEMPTS],
  );
  return rows.map((r) => r.phone);
}
