/**
 * src/cli/weekly-report.ts
 *
 * Gera o relatório semanal com o MESMO generateWeeklyReport do poller e imprime
 * mensagem, pontos para conferir e custo. Não envia nada — exceto com --send-invite.
 *
 * Uso:
 *   node dist/cli/weekly-report.js --workspace=<id> [--week=YYYY-MM-DD] [--dry-run]
 *   node dist/cli/weekly-report.js --all [--week=YYYY-MM-DD] [--dry-run]
 *   node dist/cli/weekly-report.js --send-invite --to=<5531...>
 *   node dist/cli/weekly-report.js --deliver --to=<5531...>
 *   node dist/cli/weekly-report.js --resend --workspace=<id> --to=<5531...> [--week=YYYY-MM-DD]
 *
 * --send-invite = manda já o convite da semana pronta mais recente a esse número
 *   (cria a linha de entrega), sem esperar o poller e independente do modo.
 * --deliver = faz o mesmo que o toque no botão: manda a esse número os relatórios
 *   'ok' da semana pronta mais recente que ainda não foram entregues a ele.
 * --resend = manda de novo a esse número SÓ o relatório desse workspace (texto
 *   livre: exige a janela de 24h aberta com o número, ex. tocou no convite).
 *
 * --week = segunda-feira de início (default: última semana fechada).
 * --dry-run = gera e imprime sem gravar em weekly_reports (o custo da IA é real).
 */
import { config } from '../config.js';
import { pool } from '../db.js';
import { buildWeeklyReportLlm } from '../llm/tasks.js';
import { reportWeek } from '../weekly-report/core.js';
import { fetchRecipients } from '../weekly-report/panel-client.js';
import {
  defaultDeliveryDeps, handleWeeklyReportButton, sendWeeklyInvite, weeklyReportSenderId,
} from '../weekly-report/delivery.js';
import { ensureDelivery, latestReadyWeek } from '../weekly-report/db.js';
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

async function sendInvite(): Promise<void> {
  const to = (flag('to') ?? '').replace(/\D+/g, '');
  if (!/^\d{12,13}$/.test(to)) throw new Error('use --send-invite --to=<5531...> (DDI + número)');
  const sender = weeklyReportSenderId();
  if (!sender || !config.WHATSAPP_CLOUD_ACCESS_TOKEN) throw new Error('número Cloud não configurado');
  const week = await latestReadyWeek(pool);
  if (!week) throw new Error('nenhuma semana com relatório ok');
  await ensureDelivery(pool, to, week);
  const ok = await sendWeeklyInvite(defaultDeliveryDeps(pool, sender, log), to, week);
  console.log(`convite da semana ${week} para ${to}: ${ok ? 'enviado' : 'FALHOU (ver invite_error)'}`);
  if (!ok) process.exitCode = 1;
}

async function deliver(): Promise<void> {
  const to = (flag('to') ?? '').replace(/\D+/g, '');
  if (!/^\d{12,13}$/.test(to)) throw new Error('use --deliver --to=<5531...> (DDI + número)');
  const sender = weeklyReportSenderId();
  if (!sender || !config.WHATSAPP_CLOUD_ACCESS_TOKEN) throw new Error('número Cloud não configurado');
  const r = await handleWeeklyReportButton(defaultDeliveryDeps(pool, sender, log), to, '');
  console.log(`entrega para ${to}: ${r}`);
  if (r !== 'sent') process.exitCode = 1;
}

async function resend(): Promise<void> {
  const to = (flag('to') ?? '').replace(/\D+/g, '');
  const ws = flag('workspace');
  if (!/^\d{12,13}$/.test(to) || !ws) throw new Error('use --resend --workspace=<id> --to=<5531...>');
  const sender = weeklyReportSenderId();
  if (!sender || !config.WHATSAPP_CLOUD_ACCESS_TOKEN) throw new Error('número Cloud não configurado');
  const weekStart = flag('week') ?? (await latestReadyWeek(pool));
  if (!weekStart) throw new Error('nenhuma semana com relatório ok');
  const deps = defaultDeliveryDeps(pool, sender, log);
  const [row] = (await deps.listReports(weekStart, [ws])).filter((r) => r.status === 'ok' && r.message_text);
  if (!row) throw new Error(`sem relatório ok de ${ws} na semana ${weekStart}`);
  const r = await deps.sendText(to, row.message_text!);
  console.log(`reenvio ${row.client_name ?? ws} (${weekStart}) para ${to}: ${r.ok ? 'enviado' : `FALHOU ${JSON.stringify(r)}`}`);
  if (!r.ok) process.exitCode = 1;
}

async function main(): Promise<void> {
  if (flag('resend') !== undefined) return resend();
  if (flag('send-invite') !== undefined) return sendInvite();
  if (flag('deliver') !== undefined) return deliver();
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
