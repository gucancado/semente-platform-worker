/**
 * src/weekly-report/delivery.ts — convite (template Cloud) e entrega no toque do botão.
 *
 * Convite: um por destinatário por semana, quando TODOS os workspaces dele têm
 * relatório 'ok' — ou, a partir das 10:00 SP de segunda, quando há ao menos um
 * 'ok' (o que faltar vira aviso na mensagem de pontos para conferir).
 *
 * Toque em "Receber relatórios": o webhook pega um lease curto na linha de
 * entrega (inline, para responder 200 na hora — a Meta reenvia o evento se a
 * resposta demora) e agenda o envio. A semana enviada é sempre a pronta mais
 * recente, mesmo que o botão seja de um convite antigo (basta o telefone ter
 * alguma linha de entrega). Só saem os relatórios 'ok' ainda não entregues a
 * este telefone (sent_workspace_ids, gravado mensagem a mensagem): tocar de novo
 * depois de uma falha ou de um relatório regerado manda o que faltou. Os textos
 * saem em série, 1 s entre mensagens; falha de um não para os outros.
 *
 * Telefones: só dígitos, com DDI (sem '+').
 */
import type { Pool } from 'pg';
import { config } from '../config.js';
import {
  cloudPhoneNumberIdForAgent,
  sendCloudTemplate,
  sendCloudText,
  type CloudSendResult,
  type CloudTemplateMessage,
} from '../webhook-cloud/send.js';
import {
  WEEKLY_REPORT_BUTTON_PAYLOAD_PREFIX,
  WEEKLY_REPORT_INVITE_TEMPLATE_NAME,
  weeklyInviteParams,
} from '../webhook-cloud/templates.js';
import { addDays } from '../weekly-context/core.js';
import { reportWeek } from './core.js';
import {
  claimDelivery,
  ensureDelivery,
  hasAnyDelivery,
  latestReadyWeek,
  markWorkspaceSent,
  listReportsForWeek,
  pendingInvites,
  recordInvite,
  recordSent,
  type WeeklyReportRow,
} from './db.js';
import { isGenerationDue } from './poller.js';
import { fetchRecipients, type RecipientsEntry } from './panel-client.js';
import { weekFromStart } from './whatsapp-week.js';

/** A partir desta hora de segunda (SP), convida mesmo com relatório faltando. */
export const INVITE_PARTIAL_HOUR_SP = 10;
const MESSAGE_GAP_MS = 1000;

type Log = { info: (o: unknown, m?: string) => void; warn: (o: unknown, m?: string) => void };

export type DeliveryReport = Pick<WeeklyReportRow, 'workspace_id' | 'status' | 'client_name' | 'message_text' | 'checks'>;

export type DeliveryDeps = {
  /** WEEKLY_REPORT_TEST_TO: todo destinatário vira este número (um convite só). */
  testTo: string | null;
  log?: Log;
  sleep?: (ms: number) => Promise<void>;
  /** Agenda o envio (webhook: setImmediate). Ausente = envia inline. */
  schedule?: (fn: () => Promise<void>) => void;
  latestReadyWeek: () => Promise<string | null>;
  /** O telefone tem alguma linha de entrega (de qualquer semana). */
  hasAnyDelivery: (phone: string) => Promise<boolean>;
  ensureDelivery: (phone: string, weekStart: string) => Promise<void>;
  /** Lease do envio: workspaces já entregues, ou null se outro envio está em curso. */
  claimDelivery: (phone: string, weekStart: string) => Promise<string[] | null>;
  markWorkspaceSent: (phone: string, weekStart: string, workspaceId: string) => Promise<void>;
  /** Solta o lease e grava o resultado do envio. */
  fetchRecipients: () => Promise<RecipientsEntry[]>;
  listReports: (weekStart: string, workspaceIds: string[]) => Promise<DeliveryReport[]>;
  recordSent: (phone: string, weekStart: string, count: number, error: string | null) => Promise<void>;
  recordInvite: (phone: string, weekStart: string, wamid: string | null, error: string | null) => Promise<void>;
  pendingInvites: (weekStart: string) => Promise<string[]>;
  sendText: (to: string, text: string) => Promise<CloudSendResult>;
  sendTemplate: (to: string, t: CloudTemplateMessage) => Promise<CloudSendResult>;
};

const digits = (s: string): string => s.replace(/\D+/g, '');
const errMsg = (err: unknown): string => (err as Error)?.message ?? String(err);

function sendError(r: CloudSendResult): string {
  const d = r.detail as { error?: { message?: string } } | string | undefined;
  const msg = typeof d === 'string' ? d : d?.error?.message;
  return `HTTP ${r.status ?? '?'}${msg ? ` ${msg}` : ''}`;
}

/** Telefone → workspaces (ordem de chegada). Com testTo, tudo num número só. */
export function workspacesByPhone(recipients: RecipientsEntry[], testTo: string | null = null): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const w of recipients) {
    for (const r of w.recipients) {
      const phone = testTo ? digits(testTo) : digits(r.phone);
      if (!phone) continue;
      const list = out.get(phone) ?? [];
      if (!list.includes(w.workspaceId)) list.push(w.workspaceId);
      out.set(phone, list);
    }
  }
  return out;
}

/** true a partir das 10:00 SP da segunda de geração da semana fechada. */
function partialInviteDue(now: Date): boolean {
  const week = reportWeek(now);
  const hh = String(INVITE_PARTIAL_HOUR_SP).padStart(2, '0');
  return now.getTime() >= new Date(`${addDays(week.until, 1)}T${hh}:00:00-03:00`).getTime();
}

/** Quem convidar agora (puro). Ordenado por telefone. */
export function planInvites(
  recipients: RecipientsEntry[],
  reportsByWs: Map<string, { status: 'ok' | 'failed' }>,
  now: Date,
  testTo: string | null = null,
): { phone: string; workspaceIds: string[] }[] {
  const partial = partialInviteDue(now);
  const out: { phone: string; workspaceIds: string[] }[] = [];
  for (const [phone, workspaceIds] of workspacesByPhone(recipients, testTo)) {
    const ok = workspaceIds.filter((ws) => reportsByWs.get(ws)?.status === 'ok').length;
    if (ok === workspaceIds.length || (partial && ok > 0)) out.push({ phone, workspaceIds });
  }
  return out.sort((a, b) => a.phone.localeCompare(b.phone));
}

const byName = (a: DeliveryReport, b: DeliveryReport) =>
  (a.client_name ?? a.workspace_id).localeCompare(b.client_name ?? b.workspace_id, 'pt-BR', { sensitivity: 'base' });

const checkList = (c: unknown): string[] =>
  Array.isArray(c) ? c.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : [];

export type RecipientMessage = { text: string; workspaceId: string | null };

/**
 * 1ª mensagem: "Antes de enviar: pontos para conferir" (só se houver ponto nos
 * relatórios DESTE lote ou relatório faltando); depois uma por cliente, em ordem
 * alfabética. `workspaceId` é null na mensagem de pontos. Nunca mostra id cru:
 * relatório sem nome de cliente lista os pontos sem cabeçalho.
 */
export function buildRecipientBatch(reports: DeliveryReport[], missingNames: string[]): RecipientMessage[] {
  const ok = reports.filter((r) => r.status === 'ok' && r.message_text).sort(byName);
  const blocks: string[] = [];
  for (const r of ok) {
    const items = checkList(r.checks);
    if (items.length === 0) continue;
    const list = items.map((i) => `- ${i}`).join('\n');
    blocks.push(r.client_name ? `*${r.client_name}*\n${list}` : list);
  }
  if (missingNames.length > 0) {
    blocks.push(`*Relatório não ficou pronto*\n${missingNames.map((n) => `- ${n}`).join('\n')}`);
  }
  const msgs = ok.map((r) => ({ text: r.message_text as string, workspaceId: r.workspace_id }));
  const checks = chunkBlocks('Antes de enviar: pontos para conferir', blocks, MAX_TEXT_CHARS)
    .map((text) => ({ text, workspaceId: null }));
  return [...checks, ...msgs];
}

/** Teto de texto do WhatsApp Cloud é 4096; folga para a contagem por UTF-16 da Meta. */
export const MAX_TEXT_CHARS = 4000;

/**
 * Agrupa blocos em mensagens de até `max` caracteres, cada uma com o título
 * (as seguintes com "(continuação)"). Bloco maior que o teto é cortado por linha.
 */
export function chunkBlocks(title: string, blocks: string[], max: number): string[] {
  if (blocks.length === 0) return [];
  const pieces: string[] = [];
  for (const b of blocks) {
    if (b.length <= max - title.length - 20) { pieces.push(b); continue; }
    let cur = '';
    for (const line of b.split('\n')) {
      const next = cur ? `${cur}\n${line}` : line;
      if (cur && next.length > max - title.length - 20) { pieces.push(cur); cur = line; }
      else cur = next;
    }
    if (cur) pieces.push(cur.slice(0, max - title.length - 20));
  }
  const out: string[] = [];
  let body = '';
  for (const p of pieces) {
    const head = out.length === 0 ? title : `${title} (continuação)`;
    const next = body ? `${body}\n\n${p}` : p;
    if (body && `${head}\n\n${next}`.length > max) {
      out.push(`${head}\n\n${body}`);
      body = p;
    } else body = next;
  }
  const head = out.length === 0 ? title : `${title} (continuação)`;
  out.push(`${head}\n\n${body}`);
  return out;
}

export function buildRecipientMessages(reports: DeliveryReport[], missingNames: string[]): string[] {
  return buildRecipientBatch(reports, missingNames).map((m) => m.text);
}

/** Texto do toque que não tem relatório novo a mandar. */
export const ALREADY_SENT_TEXT = 'Os relatórios desta semana já foram enviados.';

/** Manda o convite da semana a um telefone e registra (sucesso ou erro). */
export async function sendWeeklyInvite(deps: DeliveryDeps, phone: string, weekStart: string): Promise<boolean> {
  const week = weekFromStart(weekStart);
  let wamid: string | null = null;
  let error: string | null = null;
  try {
    const r = await deps.sendTemplate(phone, {
      name: WEEKLY_REPORT_INVITE_TEMPLATE_NAME,
      language: 'pt_BR',
      ...weeklyInviteParams(week.label),
      quickReplyPayload: `${WEEKLY_REPORT_BUTTON_PAYLOAD_PREFIX}${weekStart}`,
    });
    if (r.ok) wamid = r.send_id;
    else error = sendError(r);
  } catch (err) {
    error = errMsg(err);
  }
  await deps.recordInvite(phone, weekStart, wamid, error);
  if (error) deps.log?.warn({ phoneTail: phone.slice(-4), weekStart, error }, 'weekly-report: convite falhou');
  else deps.log?.info({ phoneTail: phone.slice(-4), weekStart }, 'weekly-report: convite enviado');
  return error === null;
}

/** Tick de convites (poller, só em 'auto'): cria as linhas e manda os pendentes. */
export async function runInviteTick(deps: DeliveryDeps, now: Date): Promise<number> {
  const week = reportWeek(now);
  if (!isGenerationDue(now, week)) return 0;
  const recipients = await deps.fetchRecipients();
  const ids = [...new Set(recipients.map((w) => w.workspaceId))];
  const reports = await deps.listReports(week.weekStart, ids);
  const plan = planInvites(recipients, new Map(reports.map((r) => [r.workspace_id, r])), now, deps.testTo);
  for (const p of plan) await deps.ensureDelivery(p.phone, week.weekStart);
  const planned = new Set(plan.map((p) => p.phone));
  let sent = 0;
  for (const phone of await deps.pendingInvites(week.weekStart)) {
    if (!planned.has(phone)) continue;
    if (await sendWeeklyInvite(deps, phone, week.weekStart)) sent += 1;
  }
  return sent;
}

/**
 * Envia (com o lease já pego) pontos + relatórios 'ok' da semana ainda não
 * entregues a este telefone. Cada relatório entregue é gravado na hora, para
 * uma queda no meio não reenviar o que já saiu. Nada pendente = um texto curto.
 */
export async function deliverWeeklyReports(
  deps: DeliveryDeps,
  phone: string,
  weekStart: string,
  alreadySent: string[] = [],
): Promise<void> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let count = 0;
  const errors: string[] = [];
  try {
    const recipients = await deps.fetchRecipients();
    const wsIds = workspacesByPhone(recipients, deps.testTo).get(phone) ?? [];
    const panelNames = new Map(recipients.map((w) => [w.workspaceId, w.clientName?.trim() || null]));
    const rows = await deps.listReports(weekStart, wsIds);
    const byWs = new Map(rows.map((r) => [r.workspace_id, r]));
    const ok = rows.filter((r) => r.status === 'ok' && r.message_text);
    const done = new Set(alreadySent);
    const pending = ok.filter((r) => !done.has(r.workspace_id));
    const missing = wsIds
      .filter((ws) => !ok.some((r) => r.workspace_id === ws))
      .map((ws) => panelNames.get(ws) ?? byWs.get(ws)?.client_name ?? null)
      .filter((n): n is string => !!n);
    const batch: RecipientMessage[] =
      pending.length > 0 ? buildRecipientBatch(pending, missing) : [{ text: ALREADY_SENT_TEXT, workspaceId: null }];
    for (let i = 0; i < batch.length; i++) {
      const m = batch[i]!;
      if (i > 0) await sleep(MESSAGE_GAP_MS);
      let delivered = false;
      try {
        const r = await deps.sendText(phone, m.text);
        if (r.ok) delivered = true;
        else errors.push(`msg ${i + 1}: ${sendError(r)}`);
      } catch (err) {
        errors.push(`msg ${i + 1}: ${errMsg(err)}`);
      }
      if (!delivered) continue;
      count += 1;
      if (!m.workspaceId) continue;
      try {
        await deps.markWorkspaceSent(phone, weekStart, m.workspaceId);
      } catch (err) {
        errors.push(`marcar entregue msg ${i + 1}: ${errMsg(err)}`);
      }
    }
  } catch (err) {
    errors.push(errMsg(err));
  }
  const error = errors.length > 0 ? errors.join('; ') : null;
  try {
    await deps.recordSent(phone, weekStart, count, error);
  } catch (err) {
    // O lease expira sozinho em SEND_LEASE_MINUTES.
    deps.log?.warn({ phoneTail: phone.slice(-4), weekStart, err: errMsg(err) }, 'weekly-report: gravar fim do envio falhou');
  }
  const meta = { phoneTail: phone.slice(-4), weekStart, count, error };
  if (error) deps.log?.warn(meta, 'weekly-report: entrega com erro');
  else deps.log?.info(meta, 'weekly-report: relatórios entregues');
}

/**
 * Toque no botão. 'nothing' = sem semana pronta ou telefone sem nenhuma linha de
 * entrega (não é destinatário); 'duplicate' = envio em curso (lease vivo), nada
 * sai; 'sent' = lease pego e envio agendado (ou feito). A semana do payload não
 * decide nada: vale sempre a semana pronta mais recente.
 */
export async function handleWeeklyReportButton(
  deps: DeliveryDeps,
  rawPhone: string,
  _payload: string,
): Promise<'sent' | 'duplicate' | 'nothing'> {
  const phone = digits(rawPhone);
  if (!phone) return 'nothing';
  const week = await deps.latestReadyWeek();
  if (!week) return 'nothing';
  if (!(await deps.hasAnyDelivery(phone))) return 'nothing';
  await deps.ensureDelivery(phone, week);
  const alreadySent = await deps.claimDelivery(phone, week);
  if (alreadySent === null) return 'duplicate';
  const job = () => deliverWeeklyReports(deps, phone, week, alreadySent);
  if (deps.schedule) deps.schedule(job);
  else await job();
  return 'sent';
}

/** Dependências reais. `phoneNumberId` = remetente Cloud (o número que recebeu o toque). */
export function defaultDeliveryDeps(pool: Pool, phoneNumberId: string, log?: Log): DeliveryDeps {
  return {
    testTo: config.WEEKLY_REPORT_TEST_TO ?? null,
    log,
    latestReadyWeek: () => latestReadyWeek(pool),
    hasAnyDelivery: (p) => hasAnyDelivery(pool, p),
    ensureDelivery: (p, w) => ensureDelivery(pool, p, w),
    claimDelivery: (p, w) => claimDelivery(pool, p, w),
    markWorkspaceSent: (p, w, ws) => markWorkspaceSent(pool, p, w, ws),
    fetchRecipients,
    listReports: (w, ids) => listReportsForWeek(pool, w, ids),
    recordSent: (p, w, c, e) => recordSent(pool, p, w, c, e),
    recordInvite: (p, w, id, e) => recordInvite(pool, p, w, id, e),
    pendingInvites: (w) => pendingInvites(pool, w),
    sendText: (to, text) => sendCloudText(phoneNumberId, to, text),
    sendTemplate: (to, t) => sendCloudTemplate(phoneNumberId, to, t),
  };
}

/** phone_number_id do remetente dos convites (mesmo número do aviso de queda). */
export function weeklyReportSenderId(): string | null {
  return cloudPhoneNumberIdForAgent(
    config.WHATSAPP_CLOUD_NUMBERS_JSON as Record<string, { agent: string; project: string }>,
    config.CONNECTION_NOTIFY_CLOUD_AGENT,
  );
}
