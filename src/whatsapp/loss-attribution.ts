/**
 * src/whatsapp/loss-attribution.ts
 *
 * Motivo da perda por INATIVIDADE: quem ficou devendo a próxima mensagem. PURO.
 *
 * A direção da última mensagem, crua, erra nos dois sentidos (medido em 2026-12-07,
 * 60 dias): cliente que encerra com "ok, obrigada" contava como atendente que não
 * respondeu (121 de 247 num único número), e conversa em que só a saudação
 * automática respondeu contava como lead que sumiu (228 de 860). Por isso a decisão
 * lê o fim da conversa ignorando a saudação automática de abertura e fecho de
 * cortesia. Exceção: agradecer uma PROMESSA ("vou verificar e te retorno") deixa a
 * bola com o atendente.
 *
 * Sem LLM de propósito: roda no sweep horário, precisa ser determinístico e barato.
 */
import { SYSTEM_LOSS_REASONS } from './loss-reasons.js';

// loss-reasons.ts define a ordem: [0]=lead_nao_respondeu, [1]=atendente_nao_respondeu.
const LEAD_NAO_RESPONDEU = SYSTEM_LOSS_REASONS[0].code;
const ATENDENTE_NAO_RESPONDEU = SYSTEM_LOSS_REASONS[1].code;

export interface TailMessage {
  direction: string;
  text: string;
  kind: string;
  /** Saudação automática de ABERTURA (ver TAIL_SQL em auto-loss.ts). */
  autoReply: boolean;
}

/** Palavras que sozinhas já encerram. */
const CLOSERS = new Set([
  'ok', 'okay', 'okey', 'oks', 'blz', 'beleza', 'obrigado', 'obrigada', 'brigado', 'brigada', 'obg', 'obgd',
  'obgda', 'obgdo', 'grato', 'grata', 'gratidao', 'agradeco', 'agradecido', 'agradecida', 'valeu', 'vlw', 'certo',
  'combinado', 'entendi', 'entendido', 'perfeito', 'otimo', 'otima', 'show', 'joia', 'ta', 'tabom', 'igualmente', 'imagina', 'tchau', 'amem',
]);
/** Palavras que acompanham um fecho sem mudar o sentido (nunca encerram sozinhas: "boa tarde" é saudação). */
const FILLERS = new Set([
  'muito', 'muita', 'bom', 'boa', 'bem', 'tudo', 'por', 'pela', 'pelo', 'pelas', 'a', 'o', 'e', 'de', 'desde', 'ja', 'eu', 'viu',
  'atencao', 'informacao', 'informacoes', 'retorno', 'resposta', 'ajuda', 'atendimento', 'dia', 'tarde', 'noite', 'semana',
  'voce', 'voces', 'vc', 'vcs', 'pra', 'para', 'tambem', 'nada', 'entao', 'ate', 'mais', 'logo', 'deus', 'abencoe', 'te', 'mesmo', 'sim', 'ah', 'ahh',
]);

const PROMISE = new RegExp(
  [
    'vou (verificar|ver|checar|consultar|conferir|confirmar|perguntar|te (enviar|mandar|passar|retornar|avisar|ligar)|enviar|mandar|passar|retornar|avisar|encaminhar|falar com)',
    '(ja|logo|assim que|daqui a pouco|amanha|em breve)[^.!?]* (te )?(retorno|aviso|envio|mando|passo|respondo|chamo|ligo|vejo|verifico)',
    'te (retorno|aviso|envio|mando|passo|respondo|chamo|ligo)',
    '(so )?um (momento|minuto|instante|minutinho|momentinho)',
    '(entraremos|entrarei|entro) em contato', 'retornaremos', 'aguarde',
  ].join('|'),
);

function normalize(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

export function isCourtesyClose(m: Pick<TailMessage, 'text' | 'kind'>): boolean {
  if (m.kind === 'sticker') return true;
  if (m.kind !== 'text' || m.text.trim() === '' || m.text.includes('?')) return false;
  const words = normalize(m.text).match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length === 0) return /\p{Extended_Pictographic}/u.test(m.text); // só emoji
  return words.some((w) => CLOSERS.has(w)) && words.every((w) => CLOSERS.has(w) || FILLERS.has(w));
}

/** `tail` = fim da conversa, MAIS NOVA primeiro. Nada que sobre → lead (spec §6: sem
 *  evidência de quem devia responder, o empate fica do lado do lead). */
export function lossReasonForTail(tail: TailMessage[]): string {
  let skippedCourtesy = false;
  for (const m of tail) {
    if (m.direction === 'inbound') {
      if (!isCourtesyClose(m)) return ATENDENTE_NAO_RESPONDEU;
      skippedCourtesy = true;
    } else if (!m.autoReply) {
      return skippedCourtesy && PROMISE.test(normalize(m.text)) ? ATENDENTE_NAO_RESPONDEU : LEAD_NAO_RESPONDEU;
    }
  }
  return LEAD_NAO_RESPONDEU;
}
