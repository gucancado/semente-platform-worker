import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  reportWeek, fmtPct, fmtBRL, fmtInt, singularLabel, computeChecks, buildClientMessage,
} from '../../src/weekly-report/core.js';
import type { WeeklyReportNumbers, PlatformWeek, WhatsappWeek, AiText } from '../../src/weekly-report/types.js';

const week = reportWeek(new Date('2026-11-30T11:00:00Z'));

const pw = (o: Partial<PlatformWeek> = {}): PlatformWeek => ({
  spend: 1000, impressions: 50000, clicks: 900, reach: null, linkClicks: 700, conversions: [],
  messagingConversations: null, addToCart: null, purchases: null, revenue: null, ...o,
});
const conv = (label: string, value: number, spendBasis = 1000) => ({ label, actionType: label.toLowerCase(), value, spendBasis });

function base(o: Partial<WeeklyReportNumbers> = {}): WeeklyReportNumbers {
  return {
    workspaceId: 'w1', clientName: 'Cliente', config: { contactName: 'Ana', meta: { conversions: [{ label: 'Cadastros', actionType: 'lead' }] } },
    recipients: [], google: null, balances: [],
    meta: {
      current: pw({ conversions: [conv('Cadastros', 20)], messagingConversations: 8 }),
      previous: pw({ spend: 900, impressions: 45000, clicks: 800, linkClicks: 600, conversions: [conv('Cadastros', 18, 900)], messagingConversations: 6 }),
      campaigns: [], graph: null, graphError: null,
    },
    ...o,
  };
}
const ai: AiText = { destaquesMeta: ['Campanha A: 12 cadastros a R$ 40,00'], destaquesGoogle: [], leitura: 'Semana estável.', pergunta: 'Quantos agendaram?', pontosExtras: [] };

test('reportWeek', () => {
  assert.deepEqual(week, { weekStart: '2026-11-23', since: '2026-11-23', until: '2026-11-29', prevSince: '2026-11-16', prevUntil: '2026-11-22', label: '23/11 a 29/11' });
  assert.equal(reportWeek(new Date('2026-11-30T02:00:00Z')).since, '2026-11-16');
});

test('formatters', () => {
  assert.equal(fmtPct(110, 100), '+10,0%');
  assert.equal(fmtPct(97, 100), '-3,0%');
  assert.equal(fmtPct(0, 0), '0,0%');
  assert.equal(fmtPct(5, 0), 'novo');
  assert.equal(fmtBRL(1234.56), 'R$ 1.234,56');
  assert.equal(fmtInt(12345), '12.345');
});

test('singularLabel', () => {
  assert.equal(singularLabel('Cadastros'), 'cadastro');
  assert.equal(singularLabel('Vendas'), 'venda');
  assert.equal(singularLabel('Contatos pelo site'), 'contato pelo site');
});

test('mensagem: saudação, seções omitidas, sem emoji', () => {
  const m = buildClientMessage(base(), null, ai, week);
  assert.ok(m.startsWith('Oi, Ana! Resumo da semana (23/11 a 29/11)'));
  assert.ok(!m.includes('*Google Ads*'));
  assert.ok(!m.includes('*WhatsApp*'));
  assert.ok(!/\p{Extended_Pictographic}/u.test(m));
  assert.ok(!/[ \t]+$/m.test(m));
  const n2 = base({ config: { meta: { conversions: [] } } });
  assert.ok(buildClientMessage(n2, null, ai, week).startsWith('Oi, pessoal!'));
});

test('conversão zero: custo traço', () => {
  const n = base();
  n.meta!.current.conversions = [conv('Cadastros', 0)];
  const m = buildClientMessage(n, null, ai, week);
  assert.match(m, /Cadastros: 0 \(.+\), custo por cadastro: —/);
});

test('mensagem não contém itens de computeChecks', () => {
  const n = base({ balances: [{ platform: 'meta_ads', display: 'R$ 10', runwayDays: 3 }] });
  const checks = computeChecks(n, null);
  const m = buildClientMessage(n, null, ai, week);
  assert.ok(checks.length > 0);
  for (const c of checks) assert.ok(!m.includes(c));
});

test('computeChecks', () => {
  const sal = computeChecks(base({ balances: [{ platform: 'meta_ads', display: 'x', runwayDays: 3 }] }), null);
  assert.ok(sal.some((c) => c.includes('saldo')));
  const n = base();
  n.meta!.graph = { spend: 1100, reach: 1, prevSpend: 900, prevReach: 1 };
  assert.ok(computeChecks(n, null).some((c) => c.includes('diverge')));
  n.meta!.graph = { spend: 1005, reach: 1, prevSpend: 900, prevReach: 1 };
  assert.ok(!computeChecks(n, null).some((c) => c.includes('diverge')));
  const z = base();
  z.meta!.current.conversions = [conv('Cadastros', 0)];
  assert.ok(computeChecks(z, null).some((c) => c.includes('zerada')));
  const wa: WhatsappWeek = { connected: false, numbers: [{ label: 'Atendimento', connected: false }], current: { newConversations: 1, leads: 0, qualified: 0, won: 0 }, previous: { newConversations: 1 }, topTags: [] };
  assert.ok(computeChecks(base(), wa).some((c) => c.includes('desconectado')));
  const a = base();
  a.meta!.current.conversions = [conv('Cadastros', 32)];
  a.meta!.previous.conversions = [conv('Cadastros', 10)];
  a.meta!.previous.spend = 950;
  assert.ok(computeChecks(a, null).some((c) => c.includes('atípico')));
  a.meta!.previous.spend = 500;
  assert.ok(!computeChecks(a, null).some((c) => c.includes('atípico')));
  const e = base();
  e.meta!.graphError = 'timeout';
  assert.ok(computeChecks(e, null).some((c) => c.includes('conferência pela API falhou')));
});

test('resumo geral soma investimento e não soma conversões diferentes', () => {
  const n = base({
    google: { current: pw({ spend: 500, conversions: [conv('Compras', 4, 500)] }), previous: pw({ spend: 400, conversions: [conv('Compras', 3, 400)] }), campaigns: [], graph: null, graphError: null },
  });
  const m = buildClientMessage(n, null, ai, week);
  assert.match(m, /Investimento total: R\$ 1\.500,00 \(\+15,4%\)/);
  const resumo = m.slice(m.indexOf('*Resumo geral*'));
  assert.match(resumo, /Cadastros: 20/);
  assert.match(resumo, /Compras: 4/);
  assert.ok(m.includes('O Google registra vendas com atraso'));
  const nn = base({ config: { meta: { conversions: [] }, sumSiteContactAndConversations: true } });
  nn.meta!.current.conversions = [conv('Contatos pelo site', 10)];
  const r2 = buildClientMessage(nn, null, ai, week);
  assert.match(r2, /Contatos \(site \+ conversas\): 18/);
});

test('mensagem completa (amostra)', () => {
  const n = base({
    config: { contactName: 'Ana', meta: { conversions: [{ label: 'Vendas', actionType: 'purchase' }], ecommerce: true, showAddToCart: true } },
    meta: {
      current: pw({ reach: null, conversions: [conv('Vendas', 25, 1000)], messagingConversations: 8, revenue: 3200, addToCart: 90 }),
      previous: pw({ spend: 900, impressions: 45000, clicks: 800, linkClicks: 600, conversions: [conv('Vendas', 20, 900)], messagingConversations: 6, revenue: 2520, addToCart: 80 }),
      campaigns: [], graph: { spend: 1000, reach: 21000, prevSpend: 900, prevReach: 20000 }, graphError: null,
    },
    google: { current: pw({ spend: 500, conversions: [conv('Compras', 4.4, 500)], revenue: 900 }), previous: pw({ spend: 400, conversions: [conv('Compras', 3, 400)], revenue: 700 }), campaigns: [], graph: null, graphError: null },
  });
  const wa: WhatsappWeek = { connected: true, numbers: [{ label: 'A', connected: true }], current: { newConversations: 40, leads: 20, qualified: 9, won: 3 }, previous: { newConversations: 32 }, topTags: ['orçamento', 'frete'] };
  const m = buildClientMessage(n, wa, ai, week);
  console.log('\n----- AMOSTRA -----\n' + m + '\n-------------------');
  assert.match(m, /Alcance: 21\.000 pessoas \(\+5,0%\) \| Impressões: 50\.000/);
  assert.match(m, /Receita R\$ 3\.200,00 \(\+27,0%\) \| ROAS 3,2x \(antes 2,8x\)/);
  assert.match(m, /Adições ao carrinho: 90 \(\+12,5%\)/);
  assert.match(m, /Compras: 4 \(\+33,3%\), custo por compra: R\$ 113,64/);
  assert.match(m, /40 conversas novas \(\+25,0%\), 20 leads, 9 qualificados e 3 fechados\./);
  assert.match(m, /Mais procurados: orçamento, frete\./);
});

test('saldo: runway arredondado para baixo, 0 = acabando', () => {
  const c1 = computeChecks(base({ balances: [{ platform: 'meta_ads', display: 'x', runwayDays: 2.7 }] }), null);
  assert.ok(c1.includes('Meta: saldo dura 2 dias, pedir recarga'), c1.join('|'));
  const c2 = computeChecks(base({ balances: [{ platform: 'google_ads', display: 'x', runwayDays: 1.4 }] }), null);
  assert.ok(c2.includes('Google: saldo dura 1 dia, pedir recarga'), c2.join('|'));
  const c3 = computeChecks(base({ balances: [{ platform: 'meta_ads', display: 'x', runwayDays: 0.4 }] }), null);
  assert.ok(c3.includes('Meta: saldo acabando, pedir recarga'), c3.join('|'));
});

test('valor anterior nulo: sem variação (não "novo")', () => {
  const n = base();
  n.meta!.previous.linkClicks = null;
  n.meta!.previous.messagingConversations = null;
  const m = buildClientMessage(n, null, ai, week);
  assert.match(m, /^Cliques no link: 700$/m);
  assert.match(m, /^Conversas iniciadas no WhatsApp: 8$/m);
  assert.ok(!m.includes('novo'));
});
