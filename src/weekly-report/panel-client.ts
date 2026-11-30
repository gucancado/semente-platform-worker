/**
 * src/weekly-report/panel-client.ts — leitura dos números de mídia no painel (BCD).
 * Contrato em src/weekly-report/types.ts; auth X-Panel-Token (= PANEL_TOKEN do worker,
 * mesmo padrão do vocabulário de tags em src/whatsapp/tag-vocabulary-sync.ts).
 */
import type { ReportWeek } from './core.js';
import type { WeeklyReportNumbers } from './types.js';

export type RecipientsEntry = {
  workspaceId: string;
  /** Nome do cliente no painel (opcional: painel antigo não manda). */
  clientName?: string | null;
  recipients: { userId: string; name: string; phone: string }[];
};

function panelBase(): string {
  return (process.env.PANEL_URL?.trim() || 'https://painel.beeads.com.br').replace(/\/$/, '');
}

async function panelGet(path: string): Promise<unknown> {
  const res = await fetch(`${panelBase()}${path}`, {
    headers: { 'X-Panel-Token': process.env.PANEL_TOKEN ?? '' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function fetchReportNumbers(workspaceId: string, week: ReportWeek): Promise<WeeklyReportNumbers> {
  const q = new URLSearchParams({
    since: week.since, until: week.until, prevSince: week.prevSince, prevUntil: week.prevUntil,
  });
  const body = (await panelGet(`/api/internal/weekly-report/${encodeURIComponent(workspaceId)}?${q}`)) as WeeklyReportNumbers;
  if (!body || typeof body !== 'object' || body.workspaceId !== workspaceId) {
    throw new Error('resposta do painel fora do contrato');
  }
  return body;
}

export async function fetchRecipients(): Promise<RecipientsEntry[]> {
  const body = (await panelGet('/api/internal/weekly-report/recipients')) as { workspaces?: RecipientsEntry[] };
  if (!Array.isArray(body?.workspaces)) throw new Error('resposta sem workspaces[]');
  return body.workspaces;
}
