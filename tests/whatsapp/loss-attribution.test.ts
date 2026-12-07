// tests/whatsapp/loss-attribution.test.ts  (PURO)
//
// Quem ficou devendo resposta numa conversa que morreu por inatividade. Regressão
// medida em 2026-12-07: com a direção da última mensagem crua, 121 de 247 perdas
// "atendente_nao_respondeu" de um número eram o cliente encerrando com "ok/obrigada",
// e 228 de 860 "lead_nao_respondeu" só tinham a saudação automática como resposta.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isCourtesyClose, lossReasonForTail, type TailMessage } from '../../src/whatsapp/loss-attribution.js';

const c = (text: string, kind = 'text'): TailMessage => ({ direction: 'inbound', text, kind, autoReply: false });
const a = (text: string, autoReply = false): TailMessage => ({ direction: 'outbound', text, kind: 'text', autoReply });

test('isCourtesyClose: agradecimento, aceite e emoji encerram', () => {
  for (const t of ['ok', 'Ok, obrigada!', 'Muito obrigado 🙏', 'Tá bom', 'valeu!!', 'Certo, obrigada pela atenção', '👍', 'Perfeito', 'obgda', 'Okay', 'Ah ta bom Obg !', 'tabom']) {
    assert.equal(isCourtesyClose(c(t)), true, t);
  }
  assert.equal(isCourtesyClose(c('[figurinha]', 'sticker')), true, 'figurinha');
});

test('isCourtesyClose: pergunta, saudação, pedido e arquivo NÃO encerram', () => {
  for (const t of ['ok?', 'Boa tarde', 'Bom dia, tudo bem', 'Obrigada, qual o valor', 'ok, pode mandar', 'sim', '[imagem]', '2 pessoas', '', 'Ok, vou querer']) {
    assert.equal(isCourtesyClose(c(t)), false, t);
  }
});

// Tails em ordem MAIS NOVA primeiro.
test('lossReasonForTail: cliente perguntou e ninguém respondeu → atendente', () => {
  assert.equal(lossReasonForTail([c('qual o valor?'), a('bom dia')]), 'atendente_nao_respondeu');
});

test('lossReasonForTail: atendente falou por último → lead', () => {
  assert.equal(lossReasonForTail([a('ficou R$ 200, posso reservar?'), c('qual o valor?')]), 'lead_nao_respondeu');
});

test('lossReasonForTail: cliente só agradeceu a resposta → lead (não é falta do atendente)', () => {
  assert.equal(lossReasonForTail([c('🙏'), c('ok, obrigada'), a('a diária é R$ 450'), c('qual o valor?')]), 'lead_nao_respondeu');
});

test('lossReasonForTail: agradeceu uma PROMESSA de retorno → atendente', () => {
  for (const p of ['Vou verificar e te retorno', 'Um momento, por favor', 'Boa tarde já já vejo', 'já te envio o orçamento', 'Assim que tiver a resposta te aviso']) {
    assert.equal(lossReasonForTail([c('ok, obrigada'), a(p), c('tem vaga?')]), 'atendente_nao_respondeu', p);
  }
});

test('lossReasonForTail: só a saudação automática respondeu → atendente', () => {
  assert.equal(lossReasonForTail([a('Olá! Seja bem-vindo', true), c('Quero reservar')]), 'atendente_nao_respondeu');
});

test('lossReasonForTail: sem mensagem, ou só cortesia → lead (default documentado)', () => {
  assert.equal(lossReasonForTail([]), 'lead_nao_respondeu');
  assert.equal(lossReasonForTail([c('ok')]), 'lead_nao_respondeu');
});
