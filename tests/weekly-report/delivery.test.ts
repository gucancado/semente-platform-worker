import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRecipientMessages,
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

type Fake = DeliveryDeps & { texts: [string, string][]; templates: [string, string][]; sent: unknown[]; rows: Map<string, { clicked: boolean }> };

function fake(o: { ready?: string | null; rows?: string[]; claimed?: string[] } = {}): Fake {
  const rows = new Map<string, { clicked: boolean }>();
  for (const k of o.rows ?? []) rows.set(k, { clicked: (o.claimed ?? []).includes(k) });
  const texts: [string, string][] = [];
  const templates: [string, string][] = [];
  const sent: unknown[] = [];
  const f: Fake = {
    texts, templates, sent, rows,
    testTo: null,
    sleep: async () => {},
    latestReadyWeek: async () => (o.ready === undefined ? '2026-11-23' : o.ready),
    hasDelivery: async (p, w) => rows.has(`${p}|${w}`),
    ensureDelivery: async (p, w) => { if (!rows.has(`${p}|${w}`)) rows.set(`${p}|${w}`, { clicked: false }); },
    claimDelivery: async (p, w) => {
      const r = rows.get(`${p}|${w}`);
      if (!r || r.clicked) return false;
      r.clicked = true;
      return true;
    },
    fetchRecipients: async () => recipients,
    listReports: async (_w, ids) => ids.map((id) => rep(id, id === 'w1' ? 'Alfa' : 'Beta', id === 'w1' ? ['x'] : [])),
    recordSent: async (p, w, c, e) => { sent.push({ p, w, c, e }); },
    recordInvite: async () => {},
    pendingInvites: async () => [],
    sendText: async (to, text) => { texts.push([to, text]); return { ok: true, send_id: 'wamid' }; },
    sendTemplate: async (to, t) => { templates.push([to, t.quickReplyPayload ?? '']); return { ok: true, send_id: 'wamid.t' }; },
  };
  return f;
}

test('handleWeeklyReportButton: claim falso (já tocado) → duplicate e zero envios', async () => {
  const d = fake({ rows: ['5531911111111|2026-11-23'], claimed: ['5531911111111|2026-11-23'] });
  const r = await handleWeeklyReportButton(d, '+5531911111111', 'weekly_report:2026-11-23');
  assert.equal(r, 'duplicate');
  assert.equal(d.texts.length, 0);
  assert.equal(d.sent.length, 0);
});

test('handleWeeklyReportButton: sem linha de entrega → nothing', async () => {
  const d = fake({ rows: [] });
  assert.equal(await handleWeeklyReportButton(d, '+5531911111111', 'weekly_report:2026-11-23'), 'nothing');
  assert.equal(d.texts.length, 0);
});

test('handleWeeklyReportButton: sem semana pronta → nothing', async () => {
  const d = fake({ ready: null, rows: ['5531911111111|2026-11-23'] });
  assert.equal(await handleWeeklyReportButton(d, '+5531911111111', 'weekly_report:2026-11-23'), 'nothing');
});

test('handleWeeklyReportButton: payload de semana antiga manda a semana pronta mais recente', async () => {
  const d = fake({ ready: '2026-11-23', rows: ['5531911111111|2026-11-16'] });
  const r = await handleWeeklyReportButton(d, '+5531911111111', 'weekly_report:2026-11-16');
  assert.equal(r, 'sent');
  // pontos (Alfa tem check) + Alfa + Beta
  assert.equal(d.texts.length, 3);
  assert.ok(d.texts[0]![1].startsWith('Antes de enviar'));
  assert.deepEqual(d.texts.slice(1).map((t) => t[1]), ['msg Alfa', 'msg Beta']);
  assert.deepEqual(d.sent, [{ p: '5531911111111', w: '2026-11-23', c: 3, e: null }]);
  // segundo toque não reenvia
  assert.equal(await handleWeeklyReportButton(d, '+5531911111111', 'weekly_report:2026-11-16'), 'duplicate');
  assert.equal(d.texts.length, 3);
});

test('handleWeeklyReportButton: falha de um envio não para os outros e vai para error', async () => {
  const d = fake({ rows: ['5531911111111|2026-11-23'] });
  let n = 0;
  d.sendText = async (to, text) => {
    n += 1;
    if (n === 2) return { ok: false, send_id: null, status: 400, detail: { error: { message: 'boom' } } };
    d.texts.push([to, text]);
    return { ok: true, send_id: 'w' };
  };
  assert.equal(await handleWeeklyReportButton(d, '5531911111111', 'weekly_report:2026-11-23'), 'sent');
  assert.equal(d.texts.length, 2);
  const s = d.sent[0] as { c: number; e: string | null };
  assert.equal(s.c, 2);
  assert.match(s.e ?? '', /400/);
});

test('handleWeeklyReportButton: schedule recebe o envio (webhook responde antes)', async () => {
  const d = fake({ rows: ['5531911111111|2026-11-23'] });
  const jobs: (() => Promise<void>)[] = [];
  d.schedule = (fn) => { jobs.push(fn); };
  assert.equal(await handleWeeklyReportButton(d, '5531911111111', 'weekly_report:2026-11-23'), 'sent');
  assert.equal(d.texts.length, 0);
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
