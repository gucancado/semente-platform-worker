// Relatório semanal por WhatsApp: prompt e leitura do texto da IA (código puro).
// O código monta a mensagem a partir de números; a IA devolve só trechos de texto (AiText).
import {
  fmtBRL, fmtInt, fmtPct, isAwarenessObjective, singularLabel, type AiText, type WhatsappWeek,
} from './core.js';
import type { ConvValue, PlatformReport, PlatformWeek, WeeklyReportNumbers } from './types.js';

export const WEEKLY_REPORT_SYSTEM = `Você é analista de tráfego pago da agência BeeAds e escreve trechos de texto do relatório semanal que o gerente da conta encaminha ao cliente por WhatsApp. O código monta a mensagem e os números; você fornece só os trechos de texto abaixo.

Responda SOMENTE com um JSON válido, sem texto antes ou depois e sem markdown, neste formato:
{"leitura": string, "pergunta": string, "pontosExtras": string[]}

Campos:
- leitura: de 2 a 3 frases curtas (no máximo 60 palavras) em tom de conversa com o cliente: o que mudou na semana contra a anterior, a causa provável e o próximo passo.
- pergunta: UMA pergunta curta ao cliente, útil para a próxima semana (por exemplo sobre qualidade dos contatos, promoção, sazonalidade ou disponibilidade de agenda).
- pontosExtras: no máximo UM ponto para a equipe conferir INTERNAMENTE antes de enviar (o cliente não vê), em até 12 palavras, e só se for grave: rastreamento quebrado com investimento rodando, número que contradiz o resto a ponto de o relatório estar errado, ou cliente insatisfeito com pendência prometida. Na maioria das semanas a lista fica vazia. Não repita saldo, conexão ou conversão zerada (o código já aponta) nem sugestões de otimização.

Regras:
- Português do Brasil, sem emoji, sem markdown, sem asteriscos.
- Nunca invente número: só cite números que aparecem na mensagem do usuário, no mesmo formato. Não faça contas novas além de comparar o que está dado.
- Não mencione verificações internas, saldo, recarga, alertas ou problemas de conexão na leitura nem na pergunta; isso vai só em pontosExtras.
- Se os dados forem escassos ou a semana não tiver nada relevante, diga isso com honestidade em vez de forçar uma conclusão.
- O Google registra vendas com atraso, então números do Google da semana ainda podem subir; não trate queda recente do Google como definitiva.
- Na leitura e na pergunta, fale do resultado da conta e das plataformas (Meta, Google, Pinterest, WhatsApp). Nunca cite campanha, conjunto, público ou anúncio específico, nem números deles: o cliente não recebe dados por campanha. A lista de campanhas abaixo é contexto interno, só para você entender a causa do que mudou.
- Campanha marcada como (objetivo: alcance) não busca conversão: julgue pelo alcance e pela frequência, nunca como "sem vendas" ou "sem resultado".
- Não presuma gênero do cliente.`;

function convText(c: ConvValue): string {
  const cost = c.value > 0 ? fmtBRL(c.spendBasis / c.value) : '—';
  return `${c.label}: ${fmtInt(c.value)} (custo por ${singularLabel(c.label)}: ${cost})`;
}

function findPrev(prev: PlatformWeek, c: ConvValue): ConvValue | undefined {
  return prev.conversions.find((p) => p.actionType === c.actionType && p.label === c.label)
    ?? prev.conversions.find((p) => p.label === c.label);
}

function platformText(title: string, r: PlatformReport): string {
  const c = r.current;
  const p = r.previous;
  const lines = [
    `${title} (semana atual vs anterior):`,
    `- Investimento: ${fmtBRL(c.spend)} vs ${fmtBRL(p.spend)} (${fmtPct(c.spend, p.spend)})`,
    `- Impressões: ${fmtInt(c.impressions)} vs ${fmtInt(p.impressions)} (${fmtPct(c.impressions, p.impressions)})`,
  ];
  if (c.linkClicks !== null) {
    lines.push(`- Cliques no link: ${fmtInt(c.linkClicks)} vs ${fmtInt(p.linkClicks ?? 0)} (${fmtPct(c.linkClicks, p.linkClicks ?? 0)})`);
  } else {
    lines.push(`- Cliques: ${fmtInt(c.clicks)} vs ${fmtInt(p.clicks)} (${fmtPct(c.clicks, p.clicks)})`);
  }
  for (const cv of c.conversions) {
    const pv = findPrev(p, cv);
    const prevTxt = pv ? convText(pv) : 'sem dado';
    lines.push(`- ${convText(cv)} vs ${prevTxt} (${fmtPct(cv.value, pv?.value ?? 0)})`);
  }
  if (c.messagingConversations !== null) {
    lines.push(`- Conversas iniciadas no WhatsApp: ${fmtInt(c.messagingConversations)} vs ${fmtInt(p.messagingConversations ?? 0)} (${fmtPct(c.messagingConversations, p.messagingConversations ?? 0)})`);
  }
  if (c.videoViews) lines.push(`- Visualizações de vídeo: ${fmtInt(c.videoViews)} vs ${fmtInt(p.videoViews ?? 0)} (${fmtPct(c.videoViews, p.videoViews ?? 0)})`);
  if (c.revenue !== null) lines.push(`- Receita: ${fmtBRL(c.revenue)} vs ${fmtBRL(p.revenue ?? 0)} (${fmtPct(c.revenue, p.revenue ?? 0)})`);
  if (r.campaigns.length > 0) {
    lines.push('Campanhas da semana atual (contexto interno, não citar):');
    for (const k of r.campaigns) {
      const res = k.conversions.map(convText).join('; ') || 'sem conversões';
      const msg = k.messagingConversations !== null ? `; conversas iniciadas: ${fmtInt(k.messagingConversations)}` : '';
      const obj = isAwarenessObjective(k.objective) && !(k.messagingConversations && k.messagingConversations > 0)
        ? ` (objetivo: alcance${k.reach ? `; ${fmtInt(k.reach)} pessoas alcançadas` : ''})`
        : '';
      lines.push(`- ${k.name}${obj}: investimento ${fmtBRL(k.spend)}; ${res}${msg}`);
    }
  }
  return lines.join('\n');
}

export function buildWeeklyReportPrompt(
  n: WeeklyReportNumbers,
  wa: WhatsappWeek | null,
  meetings: { title: string; summary: string | null }[],
  weekContext: string | null,
): { system: string; user: string } {
  const parts: string[] = [`Cliente: ${n.clientName}`];
  if (n.meta) parts.push(platformText('Meta Ads', n.meta));
  if (n.google) parts.push(platformText('Google Ads', n.google));
  if (n.pinterest) parts.push(platformText('Pinterest Ads', n.pinterest));
  if (!n.meta && !n.google && !n.pinterest) parts.push('(sem anúncios no período)');

  if (wa) {
    parts.push(
      `WhatsApp da semana: ${fmtInt(wa.current.newConversations)} conversas novas (${fmtPct(wa.current.newConversations, wa.previous.newConversations)}), ` +
      `${fmtInt(wa.current.leads)} leads, ${fmtInt(wa.current.qualified)} qualificados, ${fmtInt(wa.current.won)} fechados.` +
      (wa.topTags.length > 0 ? ` Mais procurados: ${wa.topTags.join(', ')}.` : ''),
    );
  } else {
    parts.push('WhatsApp: sem dados de WhatsApp para este cliente.');
  }

  const meets = meetings.filter((m) => m.summary && m.summary.trim()).map((m) => `- ${m.title}: ${m.summary!.trim()}`);
  parts.push(`Reuniões recentes (resumos):\n${meets.join('\n') || '(nenhuma reunião com resumo no período)'}`);
  parts.push(`Resumo de contexto da semana (visão interna):\n${weekContext?.trim() || '(nenhum resumo de contexto)'}`);
  return { system: WEEKLY_REPORT_SYSTEM, user: parts.join('\n\n') };
}

const EMOJI = /\p{Extended_Pictographic}/u;

const MAX_LEITURA_SENTENCES = 4;

/** Corta no fim da N-ésima frase: a leitura do relatório não pode virar parágrafo longo. */
export function capSentences(text: string, max: number): string {
  // Fim de frase = pontuação seguida de espaço: "R$ 1.234,56" não conta como fim.
  const parts = text.split(/(?<=[.!?])\s+/);
  if (parts.length <= max) return text;
  return parts.slice(0, max).join(' ').trim();
}

/** Pontos da IA na mensagem de conferência: só o mais grave, por cliente. */
export const MAX_PONTOS_EXTRAS = 1;

function strList(v: unknown, cap: number): string[] | null {
  if (!Array.isArray(v)) return null;
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== 'string') return null;
    const t = x.trim();
    if (t) out.push(t);
  }
  return out.slice(0, cap);
}

/** Lê o JSON do modelo (puro ou em ```json). null = inválido (o chamador marca o envio como falho/sem IA). */
export function parseAiText(raw: string): AiText | null {
  let s = raw.trim();
  const fence = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) s = fence[1]!.trim();
  let obj: unknown;
  try { obj = JSON.parse(s); } catch { return null; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const o = obj as Record<string, unknown>;
  // destaquesMeta/destaquesGoogle: aceitos por compatibilidade, mas não vão para a mensagem.
  const destaquesMeta = strList(o.destaquesMeta ?? [], 4) ?? [];
  const destaquesGoogle = strList(o.destaquesGoogle ?? [], 3) ?? [];
  const pontosExtras = strList(o.pontosExtras ?? [], MAX_PONTOS_EXTRAS);
  if (!pontosExtras) return null;
  if (typeof o.leitura !== 'string' || typeof o.pergunta !== 'string') return null;
  const leitura = capSentences(o.leitura.trim(), MAX_LEITURA_SENTENCES);
  const pergunta = o.pergunta.trim();
  if (!leitura || !pergunta) return null;
  if ([leitura, pergunta].some((x) => EMOJI.test(x))) return null;
  return { destaquesMeta, destaquesGoogle, leitura, pergunta, pontosExtras };
}
