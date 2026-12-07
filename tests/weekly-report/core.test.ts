import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  reportWeek, fmtPct, fmtBRL, fmtInt, singularLabel, computeChecks, buildClientMessage, metaCampaignLines,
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
  assert.equal(singularLabel('Inscrições'), 'inscrição');
  assert.equal(singularLabel('Ligações'), 'ligação');
  assert.equal(singularLabel('Conversas iniciadas'), 'conversa iniciada');
  assert.equal(singularLabel('Formulários enviados'), 'formulário enviado');
  assert.equal(singularLabel('Contatos via WhatsApp do site'), 'contato via whatsapp do site');
  assert.equal(singularLabel('Vendas no site'), 'venda no site');
});

test('mensagem: saudação, seções omitidas, sem emoji', () => {
  const m = buildClientMessage(base(), null, ai, week);
  assert.ok(m.startsWith('*Cliente*\nOi, Ana! Resumo da semana (23/11 a 29/11)'));
  assert.ok(!m.includes('*Google Ads*'));
  assert.ok(!m.includes('*WhatsApp*'));
  assert.ok(!/\p{Extended_Pictographic}/u.test(m));
  assert.ok(!/[ \t]+$/m.test(m));
  const n2 = base({ config: { meta: { conversions: [] } } });
  assert.ok(buildClientMessage(n2, null, ai, week).includes('Oi, pessoal!'));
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
  // salto de conversão não é ponto grave: fica fora da conferência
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

const camp = (name: string, spend: number, cad: number | null, msg: number | null = null) => ({
  name, spend, revenue: null, messagingConversations: msg,
  conversions: cad === null ? [] : [{ label: 'Cadastros', actionType: 'lead', value: cad, spendBasis: spend }],
});

test('destaques da Meta saem do código: top 4 por investimento, nada da IA', () => {
  const n = base();
  n.meta!.campaigns = [
    camp('Pequena', 50, 1), camp('Grande', 900, 18), camp('Zerada', 300, 0),
    camp('Média', 400, 8), camp('Quinta', 100, 2), camp('Sem gasto', 0, 5),
  ];
  const m = buildClientMessage(n, null, ai, week);
  assert.ok(!m.includes('Campanha A: 12 cadastros'));
  assert.deepEqual(metaCampaignLines(n, n.meta!), [
    '- Grande: 18 cadastros a R$ 50,00 cada',
    '- Média: 8 cadastros a R$ 50,00 cada',
    '- Zerada: R$ 300,00 investidos, sem cadastros',
    '- Quinta: 2 cadastros a R$ 50,00 cada',
  ]);
  assert.ok(m.includes('- Grande: 18 cadastros a R$ 50,00 cada'));
});

test('destaques da Meta sem conversão configurada usam conversas iniciadas', () => {
  const n = base({ config: { meta: { conversions: [] } } });
  n.meta!.campaigns = [camp('Wpp', 200, null, 10), camp('Fria', 100, null, null)];
  assert.deepEqual(metaCampaignLines(n, n.meta!), [
    '- Wpp: 10 conversas a R$ 20,00 cada',
    '- Fria: R$ 100,00 investidos, sem conversas',
  ]);
});

test('resumo geral: conversas da Meta não somem por rótulo parecido do Google (NeuroImpulse)', () => {
  const n = base({
    config: { contactName: 'Ana', meta: { conversions: [{ label: 'Contatos pelo site', actionType: 'contact' }] },
      google: { conversions: [{ label: 'Conversas iniciadas', actionType: 'g' }] }, sumSiteContactAndConversations: true },
  });
  n.meta!.current.conversions = [conv('Contatos pelo site', 5)];
  n.meta!.current.messagingConversations = 30;
  n.google = { current: pw({ spend: 500, conversions: [conv('Conversas iniciadas', 12, 500)] }), previous: pw({ spend: 400 }), campaigns: [], graph: null, graphError: null };
  const resumo = buildClientMessage(n, null, ai, week).split('*Resumo geral*')[1]!;
  assert.match(resumo, /^Conversas iniciadas: 12$/m);
  assert.match(resumo, /^Conversas iniciadas no WhatsApp: 30$/m);
  assert.ok(resumo.includes('Contatos (site + conversas): 35'));
});

test('resumo geral: rótulo idêntico entre plataformas soma numa linha', () => {
  const n = base();
  n.meta!.current.conversions = [conv('Cadastros', 20)];
  n.google = { current: pw({ spend: 500, conversions: [conv('Cadastros', 4, 500)] }), previous: pw({ spend: 400 }), campaigns: [], graph: null, graphError: null };
  const resumo = buildClientMessage(n, null, ai, week).split('*Resumo geral*')[1]!;
  assert.match(resumo, /^Cadastros: 24$/m);
  assert.match(resumo, /^Conversas iniciadas no WhatsApp: 8$/m);
});

test('campanha de alcance sem conversão é julgada pelo alcance, não por "sem vendas"', () => {
  const n = base();
  n.meta!.campaigns = [
    { ...camp('Alcance BH', 200, 0), objective: 'OUTCOME_AWARENESS', reach: 40000, impressions: 90000 },
    { ...camp('Alcance sem reach', 100, 0), objective: 'REACH', reach: null, impressions: 50000 },
    { ...camp('Vendas', 150, 0), objective: 'OUTCOME_SALES', reach: 1000, impressions: 2000 },
    { ...camp('Alcance que converteu', 90, 3), objective: 'OUTCOME_AWARENESS', reach: 9000 },
  ];
  assert.deepEqual(metaCampaignLines(n, n.meta!), [
    '- Alcance BH: 40.000 pessoas alcançadas com R$ 200,00 (R$ 5,00 por mil pessoas)',
    '- Vendas: R$ 150,00 investidos, sem cadastros',
    '- Alcance sem reach: 50.000 impressões com R$ 100,00 (R$ 2,00 por mil)',
    '- Alcance que converteu: 3 cadastros a R$ 30,00 cada',
  ]);
});

test('plural: 1 cadastro, 1 conversa nova, 1 lead', () => {
  const n = base();
  n.meta!.campaigns = [camp('Uma', 40, 1)];
  assert.deepEqual(metaCampaignLines(n, n.meta!), ['- Uma: 1 cadastro a R$ 40,00 cada']);
  const wa = { connected: true, numbers: [], current: { newConversations: 1, leads: 1, qualified: 0, won: 1 }, previous: { newConversations: 2 }, topTags: [] };
  const m = buildClientMessage(n, wa, ai, week);
  assert.match(m, /1 conversa nova \(-50,0%\), 1 lead, 0 qualificados e 1 fechado\./);
});

test('campanha de WhatsApp (objetivo engajamento) sem a conversão configurada mostra as conversas, não alcance', () => {
  const n = base();
  n.meta!.campaigns = [{ ...camp('Wpp NOVA', 55, 0, 11), objective: 'OUTCOME_ENGAGEMENT', reach: 1593 }];
  assert.deepEqual(metaCampaignLines(n, n.meta!), ['- Wpp NOVA: 11 conversas iniciadas no WhatsApp a R$ 5,00 cada']);
});

test('Pinterest: bloco próprio, entra no investimento total, nos checks e no saldo', () => {
  const n = base({
    pinterest: {
      current: pw({ spend: 210.76, impressions: 81025, clicks: 202, linkClicks: 202, conversions: [conv('Compras', 2, 210.76)], revenue: 400, saves: 15 }),
      previous: pw({ spend: 180, impressions: 70000, clicks: 150, linkClicks: 150, conversions: [conv('Compras', 1, 180)], revenue: 150, saves: 10 }),
      campaigns: [], graph: null, graphError: null,
    },
    balances: [{ platform: 'pinterest_ads', display: 'R$ 50', runwayDays: 2.4 }],
  });
  const m = buildClientMessage(n, null, ai, week);
  const bloco = m.slice(m.indexOf('*Pinterest Ads*'), m.indexOf('*Resumo geral*'));
  assert.match(bloco, /Investimento: R\$ 210,76 \(\+17,1%\)/);
  assert.match(bloco, /Impressões: 81\.025/);
  assert.match(bloco, /Salvamentos: 15/);
  assert.match(bloco, /Compras: 2/);
  assert.match(bloco, /Receita R\$ 400,00/);
  assert.match(m, /Investimento total: R\$ 1\.210,76/);
  const checks = computeChecks(n, null);
  assert.ok(checks.includes('Pinterest: saldo dura 2 dias, pedir recarga'));
  const zero = base({ pinterest: { current: pw({ spend: 100, conversions: [conv('Compras', 0, 100)] }), previous: pw(), campaigns: [], graph: null, graphError: null } });
  assert.ok(computeChecks(zero, null).some((c) => c.startsWith('Pinterest: Compras zerada')));
  // Painel antigo (sem o campo) e salvamento zero: sem bloco/linha
  assert.ok(!buildClientMessage(base(), null, ai, week).includes('Pinterest'));
  const semSaves = base({ pinterest: { current: pw({ saves: 0 }), previous: pw(), campaigns: [], graph: null, graphError: null } });
  assert.ok(!buildClientMessage(semSaves, null, ai, week).includes('Salvamentos'));
  const semReceita = base({ pinterest: { current: pw({ revenue: 0 }), previous: pw({ revenue: 0 }), campaigns: [], graph: null, graphError: null } });
  assert.ok(!buildClientMessage(semReceita, null, ai, week).includes('Receita'));
});
