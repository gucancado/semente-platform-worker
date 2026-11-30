/**
 * src/cli/weekly-report.ts
 *
 * Gera o relatório semanal com o MESMO generateWeeklyReport do poller e imprime
 * mensagem, pontos para conferir e custo. Não envia nada.
 *
 * Uso:
 *   node dist/cli/weekly-report.js --workspace=<id> [--week=YYYY-MM-DD] [--dry-run]
 *   node dist/cli/weekly-report.js --all [--week=YYYY-MM-DD] [--dry-run]
 *
 * --week = segunda-feira de início (default: última semana fechada).
 * --dry-run = gera e imprime sem gravar em weekly_reports (o custo da IA é real).
 */
import { config } from '../config.js';
import { pool } from '../db.js';
import { buildWeeklyReportLlm } from '../llm/tasks.js';
import { reportWeek } from '../weekly-report/core.js';
import { fetchRecipients } from '../weekly-report/panel-client.js';
import { defaultWeeklyReportDeps, generateWeeklyReport } from '../weekly-report/service.js';
import { weekFromStart } from '../weekly-report/whatsapp-week.js';

function flag(name: string): string | undefined {
  const hit = process.argv.slice(2).find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return undefined;
  const eq = hit.indexOf('=');
  return eq === -1 ? '' : hit.slice(eq + 1);
}

const log = {
  info: (o: unknown, m?: string) => console.log(m ?? '', JSON.stringify(o)),
  warn: (o: unknown, m?: string) => console.warn(m ?? '', JSON.stringify(o)),
};

async function main(): Promise<void> {
  const dryRun = flag('dry-run') !== undefined;
  const all = flag('all') !== undefined;
  const workspace = flag('workspace');
  const weekArg = flag('week');
  if (!all && !workspace) throw new Error('use --workspace=<id> ou --all');

  const llm = buildWeeklyReportLlm();
  if (!llm) throw new Error(`chave do provedor ${config.WEEKLY_REPORT_PROVIDER} ausente`);
  const week = weekArg ? weekFromStart(weekArg) : reportWeek(new Date());
  const ids = all ? [...new Set((await fetchRecipients()).map((w) => w.workspaceId))] : [workspace!];
  console.log(`semana ${week.label} (${week.weekStart}) · ${ids.length} workspace(s) · provider=${llm.provider} model=${llm.model}${dryRun ? ' · DRY-RUN' : ''}`);

  const deps = defaultWeeklyReportDeps(pool, llm, { effort: config.WEEKLY_REPORT_EFFORT, log, dryRun });
  let total = 0;
  let failed = 0;
  for (const ws of ids) {
    const r = await generateWeeklyReport(deps, ws, week);
    total += r.costUsd ?? 0;
    if (r.status !== 'ok') failed += 1;
    console.log(`\n===== ${r.clientName ?? ws} (${ws}) · ${r.status} · custo US$ ${(r.costUsd ?? 0).toFixed(4)} =====`);
    if (r.error) console.log(`erro: ${r.error}`);
    if (r.messageText) console.log(`\n${r.messageText}`);
    console.log('\nPontos para conferir:');
    console.log(r.checks.length ? r.checks.map((c) => `- ${c}`).join('\n') : '(nenhum)');
  }
  console.log(`\ntotal: ${ids.length} workspace(s), ${failed} falha(s), custo US$ ${total.toFixed(4)}${dryRun ? ' (nada gravado)' : ''}`);
}

main()
  .catch((err) => {
    console.error((err as Error).message ?? err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
