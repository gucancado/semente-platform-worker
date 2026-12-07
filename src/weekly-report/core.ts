// Relatório semanal por WhatsApp: montagem da mensagem e pontos para conferir (código puro).
// O código monta a mensagem a partir de números; a IA só fornece trechos de texto (AiText).
import { addDays, saoPauloParts } from '../weekly-context/core.js';
import type {
  AiText, CampaignWeek, ConvValue, PlatformReport, PlatformWeek, WeeklyReportNumbers, WhatsappWeek,
} from './types.js';

export type { AiText, WhatsappWeek } from './types.js';

export type ReportWeek = {
  weekStart: string; since: string; until: string; prevSince: string; prevUntil: string; label: string;
};

/** Última semana FECHADA (segunda a domingo, dia civil de São Paulo). */
export function reportWeek(now: Date): ReportWeek {
  const { day, dow } = saoPauloParts(now);
  const thisMonday = addDays(day, -((dow + 6) % 7));
  const since = addDays(thisMonday, -7);
  const until = addDays(since, 6);
  const dm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
  return {
    weekStart: since, since, until,
    prevSince: addDays(since, -7), prevUntil: addDays(since, -1),
    label: `${dm(since)} a ${dm(until)}`,
  };
}

function fixed(n: number, digits: number): string {
  const [int = '0', dec] = Math.abs(n).toFixed(digits).split('.');
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return dec ? `${grouped},${dec}` : grouped;
}

export function fmtPct(cur: number, prev: number): string {
  if (prev === 0) return cur > 0 ? 'novo' : '0,0%';
  const pct = ((cur - prev) / prev) * 100;
  const body = fixed(pct, 1);
  if (body === '0,0') return '0,0%';
  return `${pct > 0 ? '+' : '-'}${body}%`;
}

export const fmtBRL = (n: number): string => `${n < 0 ? '-' : ''}R$ ${fixed(n, 2)}`;
export const fmtInt = (n: number): string => `${n < 0 ? '-' : ''}${fixed(Math.round(n), 0)}`;
const fmtDec1 = (n: number): string => fixed(n, 1);

/** " (+10,0%)" ou "" quando o anterior é desconhecido (null): sem base, sem variação. */
const varOrEmpty = (cur: number, prev: number | null): string => (prev === null ? '' : ` (${fmtPct(cur, prev)})`);

/** "Cadastros" -> "cadastro"; "Contatos pelo site" -> "contato pelo site". */
// Palavras que encerram o trecho a singularizar ("contatos PELO site", "vendas NO site").
const CONNECTORS = new Set(['de', 'do', 'da', 'dos', 'das', 'no', 'na', 'nos', 'nas', 'pelo', 'pela', 'via', 'em', 'por', 'com', 'para']);

function singularWord(w: string): string {
  if (w.length <= 2 || !w.endsWith('s')) return w;
  if (w.endsWith('ões')) return `${w.slice(0, -3)}ão`;
  return w.slice(0, -1);
}

/** "Conversas iniciadas" → "conversa iniciada"; "Inscrições" → "inscrição"; "Contatos pelo site" → "contato pelo site". */
export function singularLabel(label: string): string {
  const words = label.trim().toLowerCase().split(/\s+/);
  for (let i = 0; i < words.length; i++) {
    if (CONNECTORS.has(words[i]!)) break;
    words[i] = singularWord(words[i]!);
  }
  return words.join(' ');
}

const platLabel = (p: 'meta' | 'google' | 'pinterest') => (p === 'meta' ? 'Meta' : p === 'google' ? 'Google' : 'Pinterest');

function findPrev(prev: PlatformWeek, c: ConvValue): ConvValue | undefined {
  return prev.conversions.find((p) => p.actionType === c.actionType && p.label === c.label)
    ?? prev.conversions.find((p) => p.label === c.label);
}

function convLine(c: ConvValue, prev: PlatformWeek, round: boolean, withCostVar: boolean): string {
  const p = findPrev(prev, c);
  const val = round ? Math.round(c.value) : c.value;
  const pval = p ? (round ? Math.round(p.value) : p.value) : 0;
  const cost = c.value > 0 ? c.spendBasis / c.value : null;
  const prevCost = p && p.value > 0 ? p.spendBasis / p.value : null;
  const costTxt = cost === null ? '—' : fmtBRL(cost);
  const costVar = withCostVar && cost !== null && prevCost !== null ? ` (${fmtPct(cost, prevCost)})` : '';
  return `${c.label}: ${fmtInt(val)} (${fmtPct(val, pval)}), custo por ${singularLabel(c.label)}: ${costTxt}${costVar}`;
}

function revenueLine(cur: PlatformWeek, prev: PlatformWeek): string | null {
  if (cur.revenue === null) return null;
  let line = `Receita ${fmtBRL(cur.revenue)}${varOrEmpty(cur.revenue, prev.revenue)}`;
  if (cur.spend > 0) {
    line += ` | ROAS ${fmtDec1(cur.revenue / cur.spend)}x`;
    if (prev.revenue !== null && prev.spend > 0) line += ` (antes ${fmtDec1(prev.revenue / prev.spend)}x)`;
  }
  return line;
}

const MAX_META_CAMPAIGN_LINES = 4;

// Objetivos da Meta em que a campanha não busca conversão: julgar por alcance, não por "sem vendas".
const AWARENESS_OBJECTIVES = new Set([
  'OUTCOME_AWARENESS', 'BRAND_AWARENESS', 'REACH', 'VIDEO_VIEWS', 'OUTCOME_ENGAGEMENT', 'POST_ENGAGEMENT', 'PAGE_LIKES',
]);

export function isAwarenessObjective(o: string | null | undefined): boolean {
  return !!o && AWARENESS_OBJECTIVES.has(o.toUpperCase());
}

function awarenessLine(k: CampaignWeek): string {
  if (k.reach && k.reach > 0) {
    return `- ${k.name}: ${fmtInt(k.reach)} pessoas alcançadas com ${fmtBRL(k.spend)} (${fmtBRL((k.spend / k.reach) * 1000)} por mil pessoas)`;
  }
  if (k.impressions && k.impressions > 0) {
    return `- ${k.name}: ${fmtInt(k.impressions)} impressões com ${fmtBRL(k.spend)} (${fmtBRL((k.spend / k.impressions) * 1000)} por mil)`;
  }
  return `- ${k.name}: ${fmtBRL(k.spend)} investidos em alcance`;
}

/** "1 lead" / "2 leads": escolhe a forma pelo número. */
export function plural(n: number, one: string, many: string): string {
  return `${fmtInt(n)} ${n === 1 ? one : many}`;
}

/**
 * Destaques por campanha da Meta, montados pelo código (a IA não escreve número):
 * até 4 campanhas com investimento, da maior para a menor, pela 1ª conversão
 * configurada (sem conversão configurada: conversas iniciadas, rótulo "conversas").
 */
export function metaCampaignLines(n: WeeklyReportNumbers, r: PlatformReport): string[] {
  const cfg = n.config.meta?.conversions[0] ?? null;
  const label = (cfg?.label ?? 'conversas').trim().toLowerCase();
  return r.campaigns
    .filter((k) => k.spend > 0)
    .sort((a, b) => b.spend - a.spend)
    .slice(0, MAX_META_CAMPAIGN_LINES)
    .map((k) => {
      const value = cfg
        ? (k.conversions.find((c) => c.actionType === cfg.actionType && c.label === cfg.label)
          ?? k.conversions.find((c) => c.label === cfg.label))?.value ?? 0
        : k.messagingConversations ?? 0;
      const msgs = k.messagingConversations ?? 0;
      if (value <= 0 && cfg && msgs > 0) {
        return `- ${k.name}: ${plural(msgs, 'conversa iniciada', 'conversas iniciadas')} no WhatsApp a ${fmtBRL(k.spend / msgs)} cada`;
      }
      if (value <= 0 && isAwarenessObjective(k.objective)) return awarenessLine(k);
      if (value <= 0) return `- ${k.name}: ${fmtBRL(k.spend)} investidos, sem ${label}`;
      return `- ${k.name}: ${fmtInt(value)} ${value === 1 ? singularLabel(label) : label} a ${fmtBRL(k.spend / value)} cada`;
    });
}

function metaBlock(n: WeeklyReportNumbers, r: PlatformReport): string {
  const c = r.current;
  const p = r.previous;
  const lines = ['*Meta Ads*', `Investimento: ${fmtBRL(c.spend)} (${fmtPct(c.spend, p.spend)})`];
  const reach = r.graph?.reach ?? null;
  const impr = `Impressões: ${fmtInt(c.impressions)} (${fmtPct(c.impressions, p.impressions)})`;
  if (reach !== null) {
    const pr = r.graph?.prevReach ?? null;
    lines.push(`Alcance: ${fmtInt(reach)} pessoas${pr !== null ? ` (${fmtPct(reach, pr)})` : ''} | ${impr}`);
  } else {
    lines.push(impr);
  }
  if (c.linkClicks !== null) {
    lines.push(`Cliques no link: ${fmtInt(c.linkClicks)}${varOrEmpty(c.linkClicks, p.linkClicks)}`);
  }
  for (const cv of c.conversions) lines.push(convLine(cv, p, false, true));
  if (c.messagingConversations !== null) {
    lines.push(`Conversas iniciadas no WhatsApp: ${fmtInt(c.messagingConversations)}${varOrEmpty(c.messagingConversations, p.messagingConversations)}`);
  }
  if (n.config.meta?.ecommerce) {
    const rev = revenueLine(c, p);
    if (rev) lines.push(rev);
  }
  if (n.config.meta?.showAddToCart && c.addToCart !== null) {
    lines.push(`Adições ao carrinho: ${fmtInt(c.addToCart)}${varOrEmpty(c.addToCart, p.addToCart)}`);
  }
  lines.push(...metaCampaignLines(n, r));
  return lines.join('\n');
}

function googleBlock(n: WeeklyReportNumbers, r: PlatformReport): string {
  const c = r.current;
  const p = r.previous;
  const lines = [
    '*Google Ads*',
    `Investimento: ${fmtBRL(c.spend)} (${fmtPct(c.spend, p.spend)})`,
    `Impressões: ${fmtInt(c.impressions)} (${fmtPct(c.impressions, p.impressions)})`,
    `Cliques: ${fmtInt(c.clicks)} (${fmtPct(c.clicks, p.clicks)})`,
  ];
  for (const cv of c.conversions) lines.push(convLine(cv, p, true, false));
  if (n.config.google?.ecommerce) {
    const rev = revenueLine(c, p);
    if (rev) lines.push(rev);
  }
  if (c.conversions.length > 0) {
    lines.push('O Google registra vendas com atraso, os números da semana ainda podem subir.');
  }
  return lines.join('\n');
}

function pinterestBlock(n: WeeklyReportNumbers, r: PlatformReport): string {
  const c = r.current;
  const p = r.previous;
  const lines = [
    '*Pinterest Ads*',
    `Investimento: ${fmtBRL(c.spend)} (${fmtPct(c.spend, p.spend)})`,
    `Impressões: ${fmtInt(c.impressions)} (${fmtPct(c.impressions, p.impressions)})`,
    `Cliques: ${fmtInt(c.clicks)} (${fmtPct(c.clicks, p.clicks)})`,
  ];
  if (c.saves) lines.push(`Salvamentos: ${fmtInt(c.saves)}${varOrEmpty(c.saves, p.saves ?? null)}`);
  for (const cv of c.conversions) lines.push(convLine(cv, p, true, false));
  // revenue só vem preenchida quando o painel decidiu que a conta é e-commerce.
  // Zero nas duas semanas não vira "Receita R$ 0,00 | ROAS 0,0x".
  const rev = (c.revenue ?? 0) > 0 || (p.revenue ?? 0) > 0 ? revenueLine(c, p) : null;
  if (rev) lines.push(rev);
  return lines.join('\n');
}

function whatsappBlock(wa: WhatsappWeek): string {
  const lines = [
    '*WhatsApp*',
    `${plural(wa.current.newConversations, 'conversa nova', 'conversas novas')} (${fmtPct(wa.current.newConversations, wa.previous.newConversations)}), ${plural(wa.current.leads, 'lead', 'leads')}, ${plural(wa.current.qualified, 'qualificado', 'qualificados')} e ${plural(wa.current.won, 'fechado', 'fechados')}.`,
  ];
  if (wa.topTags.length > 0) lines.push(`Mais procurados: ${wa.topTags.join(', ')}.`);
  return lines.join('\n');
}

function summaryBlock(n: WeeklyReportNumbers, ai: AiText): string {
  const cur = (n.meta?.current.spend ?? 0) + (n.google?.current.spend ?? 0) + (n.pinterest?.current.spend ?? 0);
  const prev = (n.meta?.previous.spend ?? 0) + (n.google?.previous.spend ?? 0) + (n.pinterest?.previous.spend ?? 0);
  const lines = ['*Resumo geral*', `Investimento total: ${fmtBRL(cur)} (${fmtPct(cur, prev)})`];

  // Soma só linhas de rótulo IDÊNTICO entre plataformas; rótulos diferentes (mesmo que
  // parecidos, como "Conversas iniciadas" do Google) ficam em linhas separadas.
  const byLabel = new Map<string, { label: string; value: number }>();
  const add = (r: PlatformReport | null, round: boolean) => {
    for (const c of r?.current.conversions ?? []) {
      const key = c.label.trim().toLowerCase();
      const v = round ? Math.round(c.value) : c.value;
      const e = byLabel.get(key);
      if (e) e.value += v; else byLabel.set(key, { label: c.label, value: v });
    }
  };
  add(n.meta, false);
  add(n.google, true);
  add(n.pinterest ?? null, true);

  // Conversas iniciadas da Meta são uma linha própria. Só some se a própria Meta já
  // tiver uma conversão com esse rótulo exato (seria o mesmo número contado 2x).
  const msg = n.meta?.current.messagingConversations ?? null;
  const MSG_LABEL = 'Conversas iniciadas no WhatsApp';
  const msgKey = MSG_LABEL.toLowerCase();
  const metaHasMsgLabel = (n.meta?.current.conversions ?? []).some((c) => c.label.trim().toLowerCase() === msgKey);
  if (msg !== null && !metaHasMsgLabel) {
    const e = byLabel.get(msgKey);
    if (e) e.value += msg; else byLabel.set(msgKey, { label: MSG_LABEL, value: msg });
  }
  for (const e of byLabel.values()) lines.push(`${e.label}: ${fmtInt(e.value)}`);
  if (n.config.sumSiteContactAndConversations) {
    const first = n.meta?.current.conversions[0];
    if (first && msg !== null) lines.push(`Contatos (site + conversas): ${fmtInt(first.value + msg)}`);
  }
  if (ai.leitura.trim()) lines.push(ai.leitura.trim());
  if (ai.pergunta.trim()) lines.push(ai.pergunta.trim());
  return lines.join('\n');
}

export function buildClientMessage(n: WeeklyReportNumbers, wa: WhatsappWeek | null, ai: AiText, week: ReportWeek): string {
  const name = n.config.contactName?.trim();
  const greeting = `Oi, ${name ? name : 'pessoal'}! Resumo da semana (${week.label})`;
  // Nome do cliente no topo: quem recebe vários relatórios encaminha cada um sem confundir.
  const client = n.clientName?.trim();
  const blocks = [client ? `*${client}*\n${greeting}` : greeting];
  if (n.meta) blocks.push(metaBlock(n, n.meta));
  if (n.google) blocks.push(googleBlock(n, n.google));
  if (n.pinterest) blocks.push(pinterestBlock(n, n.pinterest));
  if (wa) blocks.push(whatsappBlock(wa));
  blocks.push(summaryBlock(n, ai));
  return blocks.map((b) => b.split('\n').map((l) => l.trimEnd()).join('\n')).join('\n\n');
}

const DIVERGENCE = 0.01;

export function computeChecks(n: WeeklyReportNumbers, wa: WhatsappWeek | null): string[] {
  const out: string[] = [];

  for (const b of n.balances) {
    if (b.runwayDays !== null && b.runwayDays < 5) {
      const p = b.platform === 'meta_ads' ? 'Meta' : b.platform === 'google_ads' ? 'Google' : 'Pinterest';
      const d = Math.floor(b.runwayDays);
      out.push(d <= 0
        ? `${p}: saldo acabando, pedir recarga`
        : `${p}: saldo dura ${d} ${d === 1 ? 'dia' : 'dias'}, pedir recarga`);
    }
  }

  for (const key of ['meta', 'google', 'pinterest'] as const) {
    const r = n[key] ?? null;
    if (!r) continue;
    const p = platLabel(key);

    if (key === 'meta') {
      if (r.graphError) out.push(`Meta: conferência pela API falhou (${r.graphError})`);
      else if (r.graph) {
        const panel = r.current.spend;
        const diverge = panel > 0 ? Math.abs(r.graph.spend - panel) / panel > DIVERGENCE : r.graph.spend > 0;
        if (diverge) out.push(`Meta: investimento da API (${fmtBRL(r.graph.spend)}) diverge do painel (${fmtBRL(panel)})`);
      }
    }

    const main = r.current.conversions[0];
    if (main && main.value === 0 && r.current.spend > 0) {
      out.push(`${p}: ${main.label} zerada com ${fmtBRL(r.current.spend)} investidos`);
    }
  }

  if (wa && !wa.connected) {
    const down = wa.numbers.filter((x) => !x.connected);
    if (down.length === 0) out.push('WhatsApp: número desconectado, pedir reconexão');
    for (const x of down) out.push(`WhatsApp: número ${x.label} desconectado, pedir reconexão`);
  } else if (wa) {
    for (const x of wa.numbers.filter((y) => !y.connected)) {
      out.push(`WhatsApp: número ${x.label} desconectado, pedir reconexão`);
    }
  }

  return out;
}
