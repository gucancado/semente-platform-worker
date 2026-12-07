/**
 * src/weekly-report/service.ts — gera (e regrava) o relatório semanal de UM workspace.
 *
 * Números de mídia vêm do painel; WhatsApp, reuniões e contexto, do próprio worker.
 * A IA é chamada UMA vez e devolve só trechos de texto (AiText); o código monta a
 * mensagem (buildClientMessage) e os pontos para conferir (computeChecks + pontosExtras).
 * Qualquer falha grava 'failed' com o erro e sem mensagem (o poller tenta de novo após 1h).
 * Custo em llm_metrics com agent 'weekly-report'. Nada é enviado aqui (convites ficam no W6).
 */
import type { Pool } from 'pg';
import type { LlmUsage, TextLlm } from '../llm/types.js';
import { llmCost } from '../llm/pricing.js';
import { insertLlmMetric } from '../db.js';
import { buildClientMessage, computeChecks, type ReportWeek } from './core.js';
import { buildWeeklyReportPrompt, parseAiText } from './prompt.js';
import { upsertWeeklyReport, type WeeklyReportInput } from './db.js';
import { fetchReportNumbers } from './panel-client.js';
import { loadMeetingDigests, loadWeekContext, loadWhatsappWeek } from './whatsapp-week.js';
import type { AiText, WeeklyReportNumbers, WhatsappWeek } from './types.js';

type Log = { info: (o: unknown, m?: string) => void; warn: (o: unknown, m?: string) => void };
type Meeting = { title: string; summary: string | null };

export type WeeklyReportDeps = {
  llm: TextLlm;
  effort?: 'low' | 'medium' | 'high';
  log?: Log;
  fetchNumbers: (workspaceId: string, week: ReportWeek) => Promise<WeeklyReportNumbers>;
  loadWhatsapp: (workspaceId: string, week: ReportWeek) => Promise<WhatsappWeek | null>;
  loadMeetings: (workspaceId: string, week: ReportWeek) => Promise<Meeting[]>;
  loadWeekContext: (workspaceId: string, week: ReportWeek) => Promise<string | null>;
  /** Grava a linha em weekly_reports (no-op no --dry-run do CLI). */
  persist: (row: WeeklyReportInput) => Promise<void>;
  /** Telemetria; default insertLlmMetric (best-effort). */
  recordMetric?: (m: Parameters<typeof insertLlmMetric>[0]) => Promise<unknown>;
};

/** Dependências reais (banco + painel). */
export function defaultWeeklyReportDeps(
  pool: Pool,
  llm: TextLlm,
  opts: { effort?: 'low' | 'medium' | 'high'; log?: Log; dryRun?: boolean } = {},
): WeeklyReportDeps {
  return {
    llm,
    effort: opts.effort,
    log: opts.log,
    fetchNumbers: fetchReportNumbers,
    loadWhatsapp: (ws, w) => loadWhatsappWeek(pool, ws, w),
    loadMeetings: (ws, w) => loadMeetingDigests(pool, ws, w),
    loadWeekContext: (ws, w) => loadWeekContext(pool, ws, w),
    persist: opts.dryRun ? async () => {} : (row) => upsertWeeklyReport(pool, row),
  };
}

export type WeeklyReportResult = {
  status: 'ok' | 'failed';
  clientName: string | null;
  messageText: string | null;
  checks: string[];
  costUsd: number | null;
  error: string | null;
};

/** Teto de saída: inclui o raciocínio interno (cobrado); o JSON em si tem ~400 tokens. */
const MAX_TOKENS = 6000;
const TIMEOUT_MS = 120_000;

const errMsg = (err: unknown): string => (err as Error)?.message ?? String(err);

export async function generateWeeklyReport(
  deps: WeeklyReportDeps,
  workspaceId: string,
  week: ReportWeek,
): Promise<WeeklyReportResult> {
  const fail = async (
    error: string,
    extra: Partial<WeeklyReportInput> = {},
    checks: string[] = [],
  ): Promise<WeeklyReportResult> => {
    await deps.persist({
      workspaceId, weekStart: week.weekStart, status: 'failed', clientName: null, messageText: null,
      checks, sources: null, provider: null, model: null, tokensIn: null, tokensOut: null, costUsd: null,
      error, ...extra,
    });
    deps.log?.warn({ workspaceId, weekStart: week.weekStart, error }, 'weekly-report: geração falhou');
    return {
      status: 'failed', clientName: extra.clientName ?? null, messageText: null, checks,
      costUsd: extra.costUsd ?? null, error,
    };
  };

  let n: WeeklyReportNumbers;
  try {
    n = await deps.fetchNumbers(workspaceId, week);
  } catch (err) {
    return fail(`painel: ${errMsg(err)}`);
  }

  let wa: WhatsappWeek | null;
  let meetings: Meeting[];
  let weekContext: string | null;
  try {
    [wa, meetings, weekContext] = await Promise.all([
      deps.loadWhatsapp(workspaceId, week),
      deps.loadMeetings(workspaceId, week),
      deps.loadWeekContext(workspaceId, week),
    ]);
  } catch (err) {
    return fail(`worker: ${errMsg(err)}`, { clientName: n.clientName });
  }

  const sources = {
    meta: n.meta !== null,
    google: n.google !== null,
    pinterest: (n.pinterest ?? null) !== null,
    whatsapp: wa !== null,
    meetings: meetings.length,
    weekContext: weekContext !== null,
  };
  const baseChecks = computeChecks(n, wa);
  const { system, user } = buildWeeklyReportPrompt(n, wa, meetings, weekContext);

  const startedAt = Date.now();
  let usage: LlmUsage | null = null;
  let error: string | null = null;
  let ai: AiText | null = null;
  try {
    const r = await deps.llm.complete({
      system,
      messages: [{ role: 'user', content: user }],
      maxTokens: MAX_TOKENS,
      effort: deps.effort ?? 'medium',
      timeoutMs: TIMEOUT_MS,
    });
    usage = r.usage;
    if (r.finishReason !== 'stop') error = `finish_reason=${r.finishReason ?? 'null'}`;
    else {
      ai = parseAiText(r.text);
      if (!ai) error = 'texto da IA fora do formato';
    }
  } catch (err) {
    error = errMsg(err);
  }

  const costUsd = usage ? llmCost(deps.llm.model, usage) : null;
  // Telemetria best-effort, inclusive da tentativa que falhou.
  (deps.recordMetric ?? insertLlmMetric)({
    agent: 'weekly-report', task: 'weekly_report', provider: deps.llm.provider, model: deps.llm.model,
    tokens_in: usage?.input ?? null, tokens_out: usage?.output ?? null,
    cache_read_tokens: usage?.cachedInput ?? null, cache_write_tokens: usage?.cacheWrite ?? null,
    cost_usd: costUsd, latency_ms: Date.now() - startedAt, error, workspace_id: workspaceId,
  }).catch(() => {});

  const llmCols = {
    clientName: n.clientName, sources, provider: deps.llm.provider, model: deps.llm.model,
    tokensIn: usage?.input ?? null, tokensOut: usage?.output ?? null, costUsd,
  };
  if (!ai) return fail(error ?? 'texto da IA fora do formato', llmCols, baseChecks);

  const messageText = buildClientMessage(n, wa, ai, week);
  const checks = [...baseChecks, ...ai.pontosExtras];
  await deps.persist({
    workspaceId, weekStart: week.weekStart, status: 'ok', messageText, checks, error: null, ...llmCols,
  });
  deps.log?.info({ workspaceId, weekStart: week.weekStart, sources, costUsd }, 'weekly-report: relatório gerado');
  return { status: 'ok', clientName: n.clientName, messageText, checks, costUsd, error: null };
}
