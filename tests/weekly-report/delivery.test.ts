import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALREADY_SENT_TEXT,
  buildRecipientMessages,
  chunkBlocks,
  MAX_TEXT_CHARS,
  handleWeeklyReportButton,
  planInvites,
  runInviteTick,
  sendWeeklyInvite,
  type DeliveryDeps,
  type DeliveryReport,
} from '../../src/weekly-report/delivery.js';
import { parseCloudPayload } from '../../src/webhook-cloud/parser.js';
import type { RecipientsEntry } from '../../src/weekly-report/panel-client.js';

const R = (phone: string) => ({ userId: `u-${phone}`, name: `N ${phone}`, phone });
const recipients: RecipientsEntry[] = [
  { workspaceId: 'w1', recipients: [R('5531911111111'), R('5531922222222')] },
  { workspaceId: 'w2', recipients: [R('5531911111111')] },
];
const st = (o: Record<string, 'ok' | 'failed'>) => new Map(Object.entries(o).map(([k, v]) => [k, { status: v }]));

// Segunda 30/11/2026 (SP = UTC-3).
const at = (hhmm: string) => new Date(`2026-11-30T${hhmm}:00-03:00`);

test('planInvites: 1 de 2 ok às 09:00 → não convida quem tem os dois', () => {
  const plan = planInvites(recipients, st({ w1: 'ok' }), at('09:00'));
  // 5531922222222 só tem w1 (ok) → convidado; 5531911111111 espera w2.
  assert.deepEqual(plan, [{ phone: '5531922222222', workspaceIds: ['w1'] }]);
});

test('planInvites: o mesmo às 10:00 → convida com ≥1 ok', () => {
  const plan = planInvites(recipients, st({ w1: 'ok', w2: 'failed' }), at('10:00'));
  assert.deepEqual(plan, [
    { phone: '5531911111111', workspaceIds: ['w1', 'w2'] },
    { phone: '5531922222222', workspaceIds: ['w1'] },
  ]);
});

test('planInvites: ambos ok às 08:20 → convida', () => {
  const plan = planInvites(recipients, st({ w1: 'ok', w2: 'ok' }), at('08:20'));
  assert.equal(plan.length, 2);
  assert.deepEqual(plan[0], { phone: '5531911111111', workspaceIds: ['w1', 'w2'] });
});

test('planInvites: nenhum ok às 11:00 → ninguém', () => {
  assert.deepEqual(planInvites(recipients, st({ w1: 'failed' }), at('11:00')), []);
});

test('planInvites: WEEKLY_REPORT_TEST_TO troca todo telefone e junta os workspaces', () => {
  const plan = planInvites(recipients, st({ w1: 'ok', w2: 'ok' }), at('08:20'), '5531999990000');
  assert.deepEqual(plan, [{ phone: '5531999990000', workspaceIds: ['w1', 'w2'] }]);
});

const rep = (ws: string, name: string, checks: unknown = [], text = `msg ${name}`): DeliveryReport => ({
  workspace_id: ws, status: 'ok', client_name: name, message_text: text, checks,
});

test('buildRecipientMessages: sem checks e sem faltantes → só as mensagens de cliente, em ordem alfabética', () => {
  const msgs = buildRecipientMessages([rep('w2', 'Zeta'), rep('w1', 'Ária'), rep('w3', 'beta')], []);
  assert.deepEqual(msgs, ['msg Ária', 'msg beta', 'msg Zeta']);
});

test('buildRecipientMessages: pontos para conferir primeiro, com cliente e faltantes', () => {
  const msgs = buildRecipientMessages(
    [rep('w2', 'Zeta', ['saldo baixo']), rep('w1', 'Alfa', [])],
    ['Gama'],
  );
  assert.equal(msgs.length, 3);
  assert.ok(msgs[0]!.startsWith('Antes de enviar: pontos para conferir'));
  assert.match(msgs[0]!, /\*Zeta\*\n- saldo baixo/);
  assert.doesNotMatch(msgs[0]!, /\*Alfa\*/);
  assert.match(msgs[0]!, /Gama/);
  assert.deepEqual(msgs.slice(1), ['msg Alfa', 'msg Zeta']);
});

type Row = { sent: string[]; busy: boolean };
type Fake = DeliveryDeps & {
  texts: [string, string][]; templates: [string, string][]; sent: unknown[]; rows: Map<string, Row>;
  reports: Map<string, DeliveryReport>;
};

const P1 = '5531911111111';
const W = '2026-11-23';
const key = (p: string, w: string) => `${p}|${w}`;

function fake(o: { ready?: string | null; rows?: string[]; busy?: string[] } = {}): Fake {
  const rows = new Map<string, Row>();
  for (const k of o.rows ?? []) rows.set(k, { sent: [], busy: (o.busy ?? []).includes(k) });
  const reports = new Map<string, DeliveryReport>([
    ['w1', rep('w1', 'Alfa', ['x'])],
    ['w2', rep('w2', 'Beta', [])],
  ]);
  const texts: [string, string][] = [];
  const templates: [string, string][] = [];
  const sent: unknown[] = [];
  const f: Fake = {
    texts, templates, sent, rows, reports,
    testTo: null,
    sleep: async () => {},
    latestReadyWeek: async () => (o.ready === undefined ? W : o.ready),
    hasAnyDelivery: async (p) => [...rows.keys()].some((k) => k.startsWith(`${p}|`)),
    ensureDelivery: async (p, w) => { if (!rows.has(key(p, w))) rows.set(key(p, w), { sent: [], busy: false }); },
    claimDelivery: async (p, w) => {
      const r = rows.get(key(p, w));
      if (!r || r.busy) return null;
      r.busy = true;
      return [...r.sent];
    },
    markWorkspaceSent: async (p, w, ws) => {
      const r = rows.get(key(p, w))!;
      if (!r.sent.includes(ws)) r.sent.push(ws);
    },
    fetchRecipients: async () => recipients,
    listReports: async (_w, ids) => ids.map((id) => reports.get(id)).filter((r): r is DeliveryReport => !!r),
    recordSent: async (p, w, c, e) => {
      sent.push({ p, w, c, e });
      const r = rows.get(key(p, w));
      if (r) r.busy = false;
    },
    recordInvite: async () => {},
    pendingInvites: async () => [],
    sendText: async (to, text) => { texts.push([to, text]); return { ok: true, send_id: 'wamid' }; },
    sendTemplate: async (to, t) => { templates.push([to, t.quickReplyPayload ?? '']); return { ok: true, send_id: 'wamid.t' }; },
  };
  return f;
}

const tap = (d: Fake, payload = `weekly_report:${W}`) => handleWeeklyReportButton(d, `+${P1}`, payload);

test('handleWeeklyReportButton: lease ocupado → duplicate e zero envios', async () => {
  const d = fake({ rows: [key(P1, W)], busy: [key(P1, W)] });
  assert.equal(await tap(d), 'duplicate');
  assert.equal(d.texts.length, 0);
  assert.equal(d.sent.length, 0);
});

test('handleWeeklyReportButton: telefone sem nenhuma linha de entrega → nothing', async () => {
  const d = fake({ rows: [] });
  assert.equal(await tap(d), 'nothing');
  assert.equal(d.texts.length, 0);
  assert.equal(d.rows.size, 0);
});

test('handleWeeklyReportButton: sem semana pronta → nothing', async () => {
  const d = fake({ ready: null, rows: [key(P1, W)] });
  assert.equal(await tap(d), 'nothing');
});

test('handleWeeklyReportButton: toque de semana antiga sem linha da semana-alvo manda a semana-alvo', async () => {
  const d = fake({ ready: W, rows: [key(P1, '2026-11-16')] });
  assert.equal(await tap(d, 'weekly_report:2026-11-16'), 'sent');
  // pontos (Alfa tem check) + Alfa + Beta
  assert.equal(d.texts.length, 3);
  assert.ok(d.texts[0]![1].startsWith('Antes de enviar'));
  assert.deepEqual(d.texts.slice(1).map((t) => t[1]), ['msg Alfa', 'msg Beta']);
  assert.deepEqual(d.sent, [{ p: P1, w: W, c: 3, e: null }]);
  assert.deepEqual(d.rows.get(key(P1, W))!.sent, ['w1', 'w2']);
});

test('handleWeeklyReportButton: nada pendente → só o texto curto, sem pontos', async () => {
  const d = fake({ rows: [key(P1, W)] });
  assert.equal(await tap(d), 'sent');
  assert.equal(d.texts.length, 3);
  assert.equal(await tap(d), 'sent');
  assert.equal(d.texts.length, 4);
  assert.equal(d.texts[3]![1], ALREADY_SENT_TEXT);
  assert.equal(ALREADY_SENT_TEXT, 'Os relatórios desta semana já foram enviados.');
});

test('handleWeeklyReportButton: relatório regerado depois de envio parcial sai no toque seguinte', async () => {
  const d = fake({ rows: [key(P1, W)] });
  d.reports.set('w2', { ...rep('w2', 'Beta'), status: 'failed', message_text: null });
  assert.equal(await tap(d), 'sent');
  // pontos (Alfa + Beta faltando, por nome) + Alfa
  assert.equal(d.texts.length, 2);
  assert.match(d.texts[0]![1], /Relatório não ficou pronto\*\n- Beta/);
  assert.doesNotMatch(d.texts[0]![1], /w2/);
  assert.deepEqual(d.rows.get(key(P1, W))!.sent, ['w1']);
  // Beta regerado ok
  d.reports.set('w2', rep('w2', 'Beta', ['conferir saldo']));
  assert.equal(await tap(d), 'sent');
  assert.equal(d.texts.length, 4);
  assert.match(d.texts[2]![1], /\*Beta\*\n- conferir saldo/);
  assert.doesNotMatch(d.texts[2]![1], /Alfa/);
  assert.equal(d.texts[3]![1], 'msg Beta');
  assert.deepEqual(d.rows.get(key(P1, W))!.sent, ['w1', 'w2']);
});

test('handleWeeklyReportButton: faltante sem nome nunca aparece como id', async () => {
  const d = fake({ rows: [key(P1, W)] });
  d.reports.delete('w2');
  assert.equal(await tap(d), 'sent');
  assert.doesNotMatch(d.texts[0]![1], /w2|não ficou pronto/);
});

test('handleWeeklyReportButton: falha no meio guarda o que saiu e o novo toque manda só o resto', async () => {
  const d = fake({ rows: [key(P1, W)] });
  let n = 0;
  const realSend = d.sendText;
  d.sendText = async (to, text) => {
    n += 1;
    if (n === 3) return { ok: false, send_id: null, status: 400, detail: { error: { message: 'boom' } } };
    return realSend(to, text);
  };
  assert.equal(await tap(d), 'sent');
  assert.deepEqual(d.texts.slice(1).map((t) => t[1]), ['msg Alfa']);
  const s = d.sent[0] as { c: number; e: string | null };
  assert.equal(s.c, 2);
  assert.match(s.e ?? '', /400/);
  assert.deepEqual(d.rows.get(key(P1, W))!.sent, ['w1']);
  assert.equal(d.rows.get(key(P1, W))!.busy, false);
  d.sendText = realSend;
  assert.equal(await tap(d), 'sent');
  // só Beta (sem pontos: Beta não tem check e nada falta)
  assert.deepEqual(d.texts.slice(2).map((t) => t[1]), ['msg Beta']);
  assert.deepEqual(d.rows.get(key(P1, W))!.sent, ['w1', 'w2']);
});

test('handleWeeklyReportButton: falha no painel solta o lease e não marca nada', async () => {
  const d = fake({ rows: [key(P1, W)] });
  d.fetchRecipients = async () => { throw new Error('HTTP 503'); };
  assert.equal(await tap(d), 'sent');
  assert.equal(d.texts.length, 0);
  assert.equal(d.rows.get(key(P1, W))!.busy, false);
  assert.match((d.sent[0] as { e: string }).e, /503/);
});

test('handleWeeklyReportButton: schedule recebe o envio; toque repetido com envio agendado é duplicate', async () => {
  const d = fake({ rows: [key(P1, W)] });
  const jobs: (() => Promise<void>)[] = [];
  d.schedule = (fn) => { jobs.push(fn); };
  assert.equal(await tap(d), 'sent');
  assert.equal(d.texts.length, 0);
  assert.equal(await tap(d), 'duplicate');
  await jobs[0]!();
  assert.equal(d.texts.length, 3);
});

test('runInviteTick: convida os planejados pendentes com o payload da semana', async () => {
  const d = fake({});
  const invites: unknown[] = [];
  d.listReports = async (_w, ids) => ids.map((id) => rep(id, id));
  d.pendingInvites = async () => ['5531911111111', '5531922222222'];
  d.recordInvite = async (p, w, wamid, e) => { invites.push({ p, w, wamid, e }); };
  const n = await runInviteTick(d, at('08:20'));
  assert.equal(n, 2);
  assert.deepEqual(d.templates, [
    ['5531911111111', 'weekly_report:2026-11-23'],
    ['5531922222222', 'weekly_report:2026-11-23'],
  ]);
  assert.equal(invites.length, 2);
  assert.ok(d.rows.has('5531911111111|2026-11-23'));
});

test('runInviteTick: antes das 08:00 de segunda não faz nada', async () => {
  const d = fake({});
  d.pendingInvites = async () => ['5531911111111'];
  assert.equal(await runInviteTick(d, at('07:00')), 0);
  assert.equal(d.templates.length, 0);
});

test('sendWeeklyInvite: erro HTTP vira invite_error', async () => {
  const d = fake({});
  const invites: unknown[] = [];
  d.recordInvite = async (p, w, wamid, e) => { invites.push({ p, w, wamid, e }); };
  d.sendTemplate = async () => ({ ok: false, send_id: null, status: 400, detail: 'x' });
  const ok = await sendWeeklyInvite(d, '5531911111111', '2026-11-23');
  assert.equal(ok, false);
  assert.equal((invites[0] as { e: string }).e.includes('400'), true);
});

test('parser: botão de resposta rápida traz buttonPayload', () => {
  const body = {
    object: 'whatsapp_business_account',
    entry: [{ id: 'waba', changes: [{ field: 'messages', value: {
      metadata: { phone_number_id: '222' },
      messages: [{ from: '5531911111111', id: 'wamid.1', type: 'button', button: { text: 'Receber relatórios', payload: 'weekly_report:2026-11-23' } }],
    } }] }],
  };
  const [m] = parseCloudPayload(body, { '222': { agent: 'saturno', project: '_' } });
  assert.equal(m?.buttonPayload, 'weekly_report:2026-11-23');
  assert.equal(m?.messageText, 'Receber relatórios');
});

test('buildRecipientMessages: pontos para conferir de muitos clientes viram várias mensagens de até 4000', () => {
  const long = Array.from({ length: 8 }, (_, i) => `ponto ${i} ${'x'.repeat(80)}`);
  const reps = Array.from({ length: 11 }, (_, i) => rep(`w${i}`, `Cliente ${String(i).padStart(2, '0')}`, long));
  const msgs = buildRecipientMessages(reps, []);
  const checks = msgs.filter((m) => m.startsWith('Antes de enviar'));
  assert.ok(checks.length >= 2);
  for (const m of checks) assert.ok(m.length <= MAX_TEXT_CHARS, `tamanho ${m.length}`);
  assert.match(checks[1]!, /^Antes de enviar: pontos para conferir \(continuação\)/);
  for (let i = 0; i < 11; i++) assert.ok(checks.some((m) => m.includes(`*Cliente ${String(i).padStart(2, '0')}*`)));
  assert.equal(msgs.length, checks.length + 11);
});

test('chunkBlocks: bloco maior que o teto é cortado por linha', () => {
  const big = Array.from({ length: 100 }, (_, i) => `linha ${i} ${'y'.repeat(60)}`).join(String.fromCharCode(10));
  const out = chunkBlocks('T', [big], 1000);
  assert.ok(out.length > 1);
  for (const m of out) assert.ok(m.length <= 1000, `tamanho ${m.length}`);
  assert.deepEqual(chunkBlocks('T', [], 1000), []);
});
