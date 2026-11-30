/**
 * src/weekly-report/whatsapp-week.ts — leituras locais do worker para o relatório
 * semanal: WhatsApp da semana (getStats), digests de reunião e o resumo de contexto.
 */
import type { Pool } from 'pg';
import { getStats } from '../whatsapp/stats.js';
import { addDays } from '../weekly-context/core.js';
import { reportWeek, type ReportWeek } from './core.js';
import type { WhatsappWeek } from './types.js';

/** Limites ISO de [since 00:00, until 23:59:59.999] em São Paulo (sem horário de verão desde 2019). */
export function spDayBounds(since: string, until: string): { since: string; until: string } {
  return {
    since: new Date(`${since}T00:00:00.000-03:00`).toISOString(),
    until: new Date(`${until}T23:59:59.999-03:00`).toISOString(),
  };
}

/** Semana do relatório a partir da segunda-feira de início (YYYY-MM-DD). */
export function weekFromStart(monday: string): ReportWeek {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(monday)) throw new Error(`semana inválida: ${monday}`);
  const w = reportWeek(new Date(`${addDays(monday, 7)}T12:00:00-03:00`));
  if (w.weekStart !== monday) throw new Error(`${monday} não é segunda-feira`);
  return w;
}

const TOP_TAGS = 3;

export async function loadWhatsappWeek(pool: Pool, workspaceId: string, week: ReportWeek): Promise<WhatsappWeek | null> {
  const { rows } = await pool.query<{ label: string | null; phone: string | null; status: string }>(
    `/* wr:numbers */ SELECT label, phone, status FROM whatsapp_numbers
      WHERE workspace_id = $1 AND removed_at IS NULL ORDER BY id`,
    [workspaceId],
  );
  if (rows.length === 0) return null;
  const numbers = rows.map((r) => ({ label: r.label?.trim() || r.phone || 'sem nome', connected: r.status === 'connected' }));
  const cur = spDayBounds(week.since, week.until);
  const prev = spDayBounds(week.prevSince, week.prevUntil);
  const [c, p] = await Promise.all([
    getStats(pool, { workspaceId, since: cur.since, until: cur.until, periodBasis: 'arrival', kind: 'dm' }),
    getStats(pool, { workspaceId, since: prev.since, until: prev.until, periodBasis: 'arrival', kind: 'dm' }),
  ]);
  const topTags = Object.entries(c.byOpportunityTag)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, TOP_TAGS)
    .map(([name]) => name);
  return {
    connected: numbers.every((n) => n.connected),
    numbers,
    current: {
      newConversations: c.total,
      leads: c.byLeadStatus.lead,
      qualified: c.byQualification['qualificado'] ?? 0,
      won: c.byOpportunityStatus['ganho'] ?? 0,
    },
    previous: { newConversations: p.total },
    topTags,
  };
}

/** Digests (título + resumo) das reuniões do workspace na semana (mesma tabela de wc:meetings). */
export async function loadMeetingDigests(
  pool: Pool,
  workspaceId: string,
  week: ReportWeek,
): Promise<{ title: string; summary: string | null }[]> {
  const b = spDayBounds(week.since, week.until);
  const { rows } = await pool.query<{ title: string | null; summary: string | null }>(
    `/* wr:meetings */ SELECT title, summary FROM episodes
      WHERE workspace_id = $1 AND occurred_at >= $2::timestamptz AND occurred_at <= $3::timestamptz
      ORDER BY occurred_at`,
    [workspaceId, b.since, b.until],
  );
  return rows.map((r) => ({ title: r.title?.trim() || 'Reunião', summary: r.summary }));
}

/** Resumo de contexto (weekly_context_summaries, status ok) cuja semana cai na semana do relatório. */
export async function loadWeekContext(pool: Pool, workspaceId: string, week: ReportWeek): Promise<string | null> {
  const { rows } = await pool.query<{ summary: string | null }>(
    `/* wr:context */ SELECT summary FROM weekly_context_summaries
      WHERE workspace_id = $1 AND status = 'ok'
        AND week_start BETWEEN $2::date AND $3::date
      ORDER BY week_start DESC LIMIT 1`,
    [workspaceId, week.since, week.until],
  );
  return rows[0]?.summary ?? null;
}
