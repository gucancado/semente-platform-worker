/**
 * src/weekly-report/poller.ts — gera os relatórios da última semana fechada.
 *
 * A semana-alvo é reportWeek(now) (segunda a domingo, SP). A geração só começa na
 * segunda seguinte às 08:00 SP (depois da coleta das 03:00 do painel). A cada tick
 * (15 min) lista os workspaces com destinatário (painel) sem relatório 'ok' da
 * semana e gera um por vez; 'failed' volta a ser tentado depois de 1h (sem teto,
 * como o weekly-context). Com WEEKLY_REPORT_MODE='auto', o mesmo tick manda os
 * convites (delivery.ts:runInviteTick); em 'dry-run' só gera.
 */
import type { Pool } from 'pg';
import { config } from '../config.js';
import { defaultDeliveryDeps, runInviteTick, weeklyReportSenderId } from './delivery.js';
import { addDays } from '../weekly-context/core.js';
import { reportWeek, type ReportWeek } from './core.js';
import { listReportsForWeek, type WeeklyReportRow } from './db.js';
import { fetchRecipients, type RecipientsEntry } from './panel-client.js';
import { generateWeeklyReport, type WeeklyReportDeps } from './service.js';

export const WEEKLY_REPORT_POLL_MS = 15 * 60_000;
export const GENERATION_HOUR_SP = 8;
const RETRY_FAILED_MS = 60 * 60_000;

/** true a partir da segunda seguinte ao fim da semana-alvo, às 08:00 SP. */
export function isGenerationDue(now: Date, week: ReportWeek = reportWeek(now)): boolean {
  const hh = String(GENERATION_HOUR_SP).padStart(2, '0');
  const startsAt = new Date(`${addDays(week.until, 1)}T${hh}:00:00-03:00`);
  return now.getTime() >= startsAt.getTime();
}

/** Workspaces sem linha na semana, ou com 'failed' gerado há mais de 1h. */
export function pendingWorkspaces(ids: string[], rows: WeeklyReportRow[], now: Date): string[] {
  const byWs = new Map(rows.map((r) => [r.workspace_id, r]));
  return ids.filter((ws) => {
    const r = byWs.get(ws);
    if (!r) return true;
    if (r.status === 'ok') return false;
    return now.getTime() - r.generated_at.getTime() > RETRY_FAILED_MS;
  });
}

export type WeeklyReportTickDeps = {
  now?: () => Date;
  log?: WeeklyReportDeps['log'];
  fetchRecipients: () => Promise<RecipientsEntry[]>;
  listReports: (weekStart: string, workspaceIds: string[]) => Promise<WeeklyReportRow[]>;
  generate: (workspaceId: string, week: ReportWeek) => Promise<unknown>;
};

export async function runWeeklyReportTick(deps: WeeklyReportTickDeps): Promise<number> {
  const now = (deps.now ?? (() => new Date()))();
  const week = reportWeek(now);
  if (!isGenerationDue(now, week)) return 0;
  const ids = [...new Set((await deps.fetchRecipients()).map((w) => w.workspaceId))];
  const pending = pendingWorkspaces(ids, await deps.listReports(week.weekStart, ids), now);
  let done = 0;
  for (const ws of pending) {
    try {
      await deps.generate(ws, week);
      done += 1;
    } catch (err) {
      deps.log?.warn({ workspaceId: ws, err: (err as Error).message }, 'weekly-report: workspace lançou');
    }
  }
  return done;
}

export function startWeeklyReportPoller(pool: Pool, deps: WeeklyReportDeps): NodeJS.Timeout {
  const tickDeps: WeeklyReportTickDeps = {
    log: deps.log,
    fetchRecipients,
    listReports: (w, ids) => listReportsForWeek(pool, w, ids),
    generate: (ws, week) => generateWeeklyReport(deps, ws, week),
  };
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const n = await runWeeklyReportTick(tickDeps);
      if (n > 0) deps.log?.info({ generated: n }, 'weekly-report: tick');
      if (config.WEEKLY_REPORT_MODE === 'auto') {
        const sender = weeklyReportSenderId();
        if (!sender || !config.WHATSAPP_CLOUD_ACCESS_TOKEN) {
          deps.log?.warn({ sender: Boolean(sender) }, 'weekly-report: convites NÃO enviados — número Cloud não configurado');
        } else {
          const invited = await runInviteTick(defaultDeliveryDeps(pool, sender, deps.log), new Date());
          if (invited > 0) deps.log?.info({ invited }, 'weekly-report: convites enviados');
        }
      }
    } catch (err) {
      deps.log?.warn({ err: (err as Error).message }, 'weekly-report: tick falhou');
    } finally {
      running = false;
    }
  };
  setTimeout(tick, 60_000); // primeiro tick 1 min após o boot
  return setInterval(tick, WEEKLY_REPORT_POLL_MS);
}
