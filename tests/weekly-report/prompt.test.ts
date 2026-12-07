/** tests/weekly-report/prompt.test.ts — prompt e parse do texto da IA. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildWeeklyReportPrompt, parseAiText, WEEKLY_REPORT_SYSTEM } from '../../src/weekly-report/prompt.js';
import type { WeeklyReportNumbers, WhatsappWeek } from '../../src/weekly-report/types.js';

const week = (spend: number, conv: number) => ({
  spend, impressions: 10000, clicks: 300, reach: null, linkClicks: 250,
  conversions: [{ label: 'Cadastros', actionType: 'lead', value: conv, spendBasis: spend }],
  messagingConversations: null, addToCart: null, purchases: null, revenue: null,
});
const numbers: WeeklyReportNumbers = {
  workspaceId: 'w', clientName: 'Cliente X', config: {}, recipients: [],
  meta: {
    current: week(1500, 30), previous: week(1000, 20),
    campaigns: [{ name: 'Camp Alfa', spend: 900, conversions: [{ label: 'Cadastros', actionType: 'lead', value: 18, spendBasis: 900 }], messagingConversations: null, revenue: null }],
    graph: null, graphError: null,
  },
  google: null, balances: [],
};
const wa: WhatsappWeek = {
  connected: true, numbers: [], current: { newConversations: 12, leads: 8, qualified: 3, won: 1 },
  previous: { newConversations: 10 }, topTags: ['Botox'],
};
const good = { destaquesMeta: ['a', 'b'], destaquesGoogle: [], leitura: 'Subiu.', pergunta: 'Algo mudou?', pontosExtras: [] };

test('parseAiText aceita JSON puro e dentro de ```json', () => {
  assert.deepEqual(parseAiText(JSON.stringify(good)), good);
  assert.deepEqual(parseAiText('```json\n' + JSON.stringify(good) + '\n```'), good);
});

test('parseAiText recusa faltando leitura, emoji, vazios; destaques são tolerados', () => {
  const { leitura: _l, ...semLeitura } = good;
  assert.equal(parseAiText(JSON.stringify(semLeitura)), null);
  assert.deepEqual(parseAiText(JSON.stringify({ ...good, destaquesMeta: 'x' }))?.destaquesMeta, []);
  const { destaquesMeta: _d, destaquesGoogle: _g, ...semDestaques } = good;
  assert.equal(parseAiText(JSON.stringify(semDestaques))?.leitura, 'Subiu.');
  assert.ok(!WEEKLY_REPORT_SYSTEM.includes('destaquesMeta'));
  assert.equal(parseAiText(JSON.stringify({ ...good, leitura: 'Boa semana 🚀' })), null);
  assert.equal(parseAiText(JSON.stringify({ ...good, pergunta: 'ok 😀' })), null);
  assert.equal(parseAiText(JSON.stringify({ ...good, leitura: '   ' })), null);
  assert.equal(parseAiText(JSON.stringify({ ...good, pergunta: '' })), null);
  assert.equal(parseAiText('não é json'), null);
});

test('parseAiText corta listas e trima', () => {
  const r = parseAiText(JSON.stringify({
    ...good,
    destaquesMeta: ['1', '2', '3', '4', '5', '6'], destaquesGoogle: ['1', '2', '3', '4'],
    pontosExtras: ['1', '2', '3', '4', '5', '6', '7'], leitura: '  oi  ',
  }));
  assert.equal(r?.destaquesMeta.length, 4);
  assert.equal(r?.destaquesGoogle.length, 3);
  assert.equal(r?.pontosExtras.length, 1);
  assert.equal(r?.leitura, 'oi');
});

test('prompt: user traz números formatados, campanhas, WhatsApp, reuniões e contexto', () => {
  const { system, user } = buildWeeklyReportPrompt(numbers, wa, [{ title: 'Alinhamento', summary: 'Falamos de verba' }], 'Cliente pediu novo criativo.');
  assert.equal(system, WEEKLY_REPORT_SYSTEM);
  assert.match(system, /JSON/);
  assert.match(user, /Cliente X/);
  assert.match(user, /R\$ 1\.500,00/);
  assert.match(user, /R\$ 1\.000,00/);
  assert.match(user, /\+50,0%/);
  assert.match(user, /Camp Alfa/);
  assert.match(system, /Nunca cite campanha/);
  assert.match(user, /12 conversas novas/);
  assert.match(user, /Alinhamento: Falamos de verba/);
  assert.match(user, /Cliente pediu novo criativo\./);
});

test('prompt: sem contexto, reuniões, WhatsApp nem Google, diz que não há', () => {
  const { user } = buildWeeklyReportPrompt(numbers, null, [], null);
  assert.match(user, /nenhum resumo/i);
  assert.match(user, /nenhuma reunião/i);
  assert.match(user, /sem dados de WhatsApp/i);
  assert.doesNotMatch(user, /Google Ads/);
});

test('leitura é cortada em 4 frases; ponto de milhar não conta como fim de frase', () => {
  const longa = 'Investimos R$ 1.234,56 na semana. Subiu. Caiu. Ficou. Sobrou esta.';
  const r = parseAiText(JSON.stringify({ leitura: longa, pergunta: 'Ok?', pontosExtras: [] }));
  assert.equal(r?.leitura, 'Investimos R$ 1.234,56 na semana. Subiu. Caiu. Ficou.');
});

test('prompt marca campanha de alcance', () => {
  const n = {
    workspaceId: 'w', clientName: 'C', config: { meta: { conversions: [] } }, recipients: [], google: null, balances: [],
    meta: {
      current: week(100, 0), previous: week(100, 0), graph: null, graphError: null,
      campaigns: [{ name: 'Topo', spend: 100, conversions: [], messagingConversations: null, revenue: null, objective: 'OUTCOME_AWARENESS', reach: 5000 }],
    },
  } as unknown as WeeklyReportNumbers;
  const { user, system } = buildWeeklyReportPrompt(n, null, [], null);
  assert.match(user, /- Topo \(objetivo: alcance; 5\.000 pessoas alcançadas\): investimento/);
  assert.match(system, /objetivo: alcance/);
});
