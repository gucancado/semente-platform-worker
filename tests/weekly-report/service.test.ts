import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reportWeek } from '../../src/weekly-report/core.js';
import { generateWeeklyReport, type WeeklyReportDeps } from '../../src/weekly-report/service.js';
import { isGenerationDue, pendingWorkspaces, runWeeklyReportTick } from '../../src/weekly-report/poller.js';
import { contextWeekStart, spDayBounds, topTagNames, weekFromStart } from '../../src/weekly-report/whatsapp-week.js';
import type { WeeklyReportInput, WeeklyReportRow } from '../../src/weekly-report/db.js';
import type { PlatformWeek, WeeklyReportNumbers } from '../../src/weekly-report/types.js';
import type { LlmCompleteArgs, LlmCompleteResult, TextLlm } from '../../src/llm/types.js';

const week = reportWeek(new Date('2026-11-30T12:00:00Z'));

const pw = (o: Partial<PlatformWeek> = {}): PlatformWeek => ({
  spend: 1000, impressions: 50000, clicks: 900, reach: null, linkClicks: 700, conversions: [],
  messagingConversations: null, addToCart: null, purchases: null, revenue: null, ...o,
});

function numbers(): WeeklyReportNumbers {
  return {
    workspaceId: 'w1', clientName: 'Cliente X', config: { contactName: 'Ana', meta: { conversions: [{ label: 'Cadastros', actionType: 'lead' }] } },
    recipients: [{ userId: 'u1', name: 'Lucas', phone: '5531999999999' }],
    meta: {
      current: pw({ conversions: [{ label: 'Cadastros', actionType: 'lead', value: 0, spendBasis: 1000 }] }),
      previous: pw({ spend: 900, conversions: [{ label: 'Cadastros', actionType: 'lead', value: 10, spendBasis: 900 }] }),
      campaigns: [], graph: null, graphError: null,
    },
    google: null,
    balances: [{ platform: 'meta_ads', display: 'R$ 10,00', runwayDays: 2.5 }],
  };
}

const VALID = JSON.stringify({
  destaquesMeta: ['Campanha A: 0 cadastros'], destaquesGoogle: [], leitura: 'Semana fraca.', pergunta: 'Mudou algo no site?',
  pontosExtras: ['conferir pixel do formulário'],
});

function fakeLlm(text: string | Error, finishReason: LlmCompleteResult['finishReason'] = 'stop'): TextLlm & { calls: LlmCompleteArgs[] } {
  const calls: LlmCompleteArgs[] = [];
  return {
    provider: 'anthropic', model: 'claude-sonnet-5-5', calls,
    async complete(args) {
      calls.push(args);
      if (text instanceof Error) throw text;
      return { text, usage: { input: 1000, output: 200, cachedInput: 0, cacheWrite: 0 }, model: 'claude-sonnet-5-5', provider: 'anthropic', finishReason };
    },
  };
}

function deps(llm: TextLlm, over: Partial<WeeklyReportDeps> = {}) {
  const persisted: WeeklyReportInput[] = [];
  const metrics: unknown[] = [];
  const d: WeeklyReportDeps = {
    llm,
    fetchNumbers: async () => numbers(),
    loadWhatsapp: async () => null,
    loadMeetings: async () => [{ title: 'Reunião', summary: 'Falamos do site.' }],
    loadWeekContext: async () => 'contexto',
    persist: async (r) => { persisted.push(r); },
    recordMetric: async (m) => { metrics.push(m); },
    ...over,
  };
  return { d, persisted, metrics };
}

test('IA inválida → failed, sem mensagem, persiste e mede', async () => {
  const { d, persisted, metrics } = deps(fakeLlm('isso não é json'));
  const r = await generateWeeklyReport(d, 'w1', week);
  assert.equal(r.status, 'failed');
  assert.equal(r.messageText, null);
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0]!.status, 'failed');
  assert.equal(persisted[0]!.messageText, null);
  assert.equal(persisted[0]!.weekStart, '2026-11-23');
  assert.ok(persisted[0]!.error);
  assert.equal(metrics.length, 1);
  assert.equal((metrics[0] as { agent: string }).agent, 'weekly-report');
});

test('IA válida → ok, mensagem montada, checks = computeChecks + pontosExtras', async () => {
  const llm = fakeLlm(VALID);
  const { d, persisted, metrics } = deps(llm);
  const r = await generateWeeklyReport(d, 'w1', week);
  assert.equal(r.status, 'ok');
  assert.ok(r.messageText?.includes('*Meta Ads*'));
  assert.ok(r.messageText?.startsWith('Oi, Ana! Resumo da semana (23/11 a 29/11)'));
  assert.ok(r.checks.includes('Meta: saldo dura 2 dias, pedir recarga'), r.checks.join('|'));
  assert.ok(r.checks.some((c) => c.includes('zerada')));
  assert.ok(r.checks.includes('conferir pixel do formulário'));
  assert.ok(r.costUsd !== null && r.costUsd > 0);
  assert.equal(persisted[0]!.status, 'ok');
  assert.equal(persisted[0]!.clientName, 'Cliente X');
  assert.deepEqual(persisted[0]!.checks, r.checks);
  assert.equal(llm.calls.length, 1);
  assert.equal(llm.calls[0]!.maxTokens, 6000);
  assert.ok(llm.calls[0]!.messages[0]!.content.includes('Falamos do site.'));
  const m = metrics[0] as { agent: string; task: string; workspace_id: string; error: string | null };
  assert.equal(m.task, 'weekly_report');
  assert.equal(m.workspace_id, 'w1');
  assert.equal(m.error, null);
});

test('finishReason ≠ stop → failed', async () => {
  const { d } = deps(fakeLlm(VALID, 'length'));
  const r = await generateWeeklyReport(d, 'w1', week);
  assert.equal(r.status, 'failed');
  assert.match(r.error ?? '', /finish_reason=length/);
});

test('LLM lança → failed com erro', async () => {
  const { d, persisted } = deps(fakeLlm(new Error('boom')));
  const r = await generateWeeklyReport(d, 'w1', week);
  assert.equal(r.status, 'failed');
  assert.equal(persisted[0]!.error, 'boom');
});

test('painel falha → failed sem chamar a IA', async () => {
  const llm = fakeLlm(VALID);
  const { d, persisted, metrics } = deps(llm, { fetchNumbers: async () => { throw new Error('HTTP 404'); } });
  const r = await generateWeeklyReport(d, 'w1', week);
  assert.equal(r.status, 'failed');
  assert.equal(llm.calls.length, 0);
  assert.equal(metrics.length, 0);
  assert.match(persisted[0]!.error ?? '', /painel: HTTP 404/);
});

test('spDayBounds e weekFromStart', () => {
  assert.deepEqual(spDayBounds('2026-11-23', '2026-11-29'), {
    since: '2026-11-23T03:00:00.000Z', until: '2026-11-30T02:59:59.999Z',
  });
  assert.deepEqual(weekFromStart('2026-11-23'), week);
  assert.throws(() => weekFromStart('2026-11-24'));
});

test('isGenerationDue: segunda 08:00 SP depois da semana', () => {
  // 30/11 segunda: 07:59 SP = 10:59Z
  assert.equal(isGenerationDue(new Date('2026-11-30T10:59:00Z')), false);
  assert.equal(isGenerationDue(new Date('2026-11-30T11:00:00Z')), true);
  assert.equal(isGenerationDue(new Date('2026-12-03T15:00:00Z')), true);
  // domingo 29/11 23:00 SP: semana-alvo 16/11, já vencida
  assert.equal(isGenerationDue(new Date('2026-11-30T02:00:00Z')), true);
});

const row = (ws: string, status: 'ok' | 'failed', ageMin: number, now: Date): WeeklyReportRow => ({
  workspace_id: ws, week_start: '2026-11-23', status, client_name: null, message_text: null, checks: [], sources: null,
  provider: null, model: null, tokens_in: null, tokens_out: null, cost_usd: null, error: null,
  generated_at: new Date(now.getTime() - ageMin * 60_000),
});

test('pendingWorkspaces: sem linha, ou failed há mais de 1h', () => {
  const now = new Date('2026-11-30T12:00:00Z');
  const rows = [row('a', 'ok', 5, now), row('b', 'failed', 30, now), row('c', 'failed', 61, now)];
  assert.deepEqual(pendingWorkspaces(['a', 'b', 'c', 'd'], rows, now), ['c', 'd']);
});

test('runWeeklyReportTick: antes das 8h não gera; depois gera só os pendentes', async () => {
  const generated: string[] = [];
  const base = {
    fetchRecipients: async () => [{ workspaceId: 'a', recipients: [] }, { workspaceId: 'd', recipients: [] }],
    listReports: async (_w: string, ids: string[]) => (ids.includes('a') ? [row('a', 'ok', 5, new Date())] : []),
    generate: async (ws: string) => { generated.push(ws); },
  };
  assert.equal(await runWeeklyReportTick({ ...base, now: () => new Date('2026-11-30T10:00:00Z') }), 0);
  assert.deepEqual(generated, []);
  assert.equal(await runWeeklyReportTick({ ...base, now: () => new Date('2026-11-30T11:30:00Z') }), 1);
  assert.deepEqual(generated, ['d']);
});

test('contextWeekStart: resumo gerado na segunda seguinte (cobre a semana do relatório)', () => {
  assert.equal(contextWeekStart(week), '2026-11-30');
  assert.equal(contextWeekStart(weekFromStart('2026-12-28')), '2027-01-04');
});

test('topTagNames: 3 nomes mais frequentes (chaves de byOpportunityTag = nome da tag)', () => {
  assert.deepEqual(topTagNames({ frete: 2, 'orçamento': 9, botox: 5, preenchimento: 5, outro: 1 }), ['orçamento', 'botox', 'preenchimento']);
  assert.deepEqual(topTagNames({}), []);
});
