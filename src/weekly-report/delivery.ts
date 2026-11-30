/**
 * src/weekly-report/delivery.ts — convite (template Cloud) e entrega no toque do botão.
 *
 * Convite: um por destinatário por semana, quando TODOS os workspaces dele têm
 * relatório 'ok' — ou, a partir das 10:00 SP de segunda, quando há ao menos um
 * 'ok' (o que faltar vira aviso na mensagem de pontos para conferir).
 *
 * Toque em "Receber relatórios": o webhook faz o claim atômico na linha de
 * entrega (inline, para responder 200 na hora — a Meta reenvia o evento se a
 * resposta demora) e agenda o envio. A semana enviada é sempre a pronta mais
 * recente, mesmo que o botão seja de um convite antigo. Os textos saem em série,
 * 1 s entre mensagens (ordem de chegada); falha de um não para os outros.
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
  getDelivery,
  latestReadyWeek,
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
  hasDelivery: (phone: string, weekStart: string) => Promise<boolean>;
  ensureDelivery: (phone: string, weekStart: string) => Promise<void>;
  claimDelivery: (phone: string, weekStart: string) => Promise<boolean>;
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

/**
 * 1ª mensagem: "Antes de enviar: pontos para conferir" (só se houver ponto ou
 * relatório faltando); depois uma por cliente, em ordem alfabética.
 */
export function buildRecipientMessages(reports: DeliveryReport[], missingNames: string[]): string[] {
  const ok = reports.filter((r) => r.status === 'ok' && r.message_text).sort(byName);
  const blocks: string[] = [];
  for (const r of ok) {
    const items = checkList(r.checks);
    if (items.length > 0) blocks.push(`*${r.client_name ?? r.workspace_id}*\n${items.map((i) => `- ${i}`).join('\n')}`);
  }
  if (missingNames.length > 0) {
    blocks.push(`*Relatório não ficou pronto*\n${missingNames.map((n) => `- ${n}`).join('\n')}`);
  }
  const msgs = ok.map((r) => r.message_text as string);
  return blocks.length > 0 ? [`Antes de enviar: pontos para conferir\n\n${blocks.join('\n\n')}`, ...msgs] : msgs;
}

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

/** Envia pontos + relatórios da semana a um telefone (já com claim feito). */
export async function deliverWeeklyReports(deps: DeliveryDeps, phone: string, weekStart: string): Promise<void> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let count = 0;
  const errors: string[] = [];
  try {
    const wsIds = workspacesByPhone(await deps.fetchRecipients(), deps.testTo).get(phone) ?? [];
    const rows = await deps.listReports(weekStart, wsIds);
    const byWs = new Map(rows.map((r) => [r.workspace_id, r]));
    const ok = rows.filter((r) => r.status === 'ok' && r.message_text);
    const missing = wsIds
      .filter((ws) => !ok.some((r) => r.workspace_id === ws))
      .map((ws) => byWs.get(ws)?.client_name ?? ws);
    const msgs = ok.length > 0 ? buildRecipientMessages(ok, missing) : [];
    if (msgs.length === 0) errors.push('sem relatório pronto para este telefone');
    for (let i = 0; i < msgs.length; i++) {
      if (i > 0) await sleep(MESSAGE_GAP_MS);
      try {
        const r = await deps.sendText(phone, msgs[i]!);
        if (r.ok) count += 1;
        else errors.push(`msg ${i + 1}: ${sendError(r)}`);
      } catch (err) {
        errors.push(`msg ${i + 1}: ${errMsg(err)}`);
      }
    }
  } catch (err) {
    errors.push(errMsg(err));
  }
  const error = errors.length > 0 ? errors.join('; ') : null;
  await deps.recordSent(phone, weekStart, count, error);
  const meta = { phoneTail: phone.slice(-4), weekStart, count, error };
  if (error) deps.log?.warn(meta, 'weekly-report: entrega com erro');
  else deps.log?.info(meta, 'weekly-report: relatórios entregues');
}

/**
 * Toque no botão. 'nothing' = sem semana pronta ou telefone sem convite;
 * 'duplicate' = já tocado; 'sent' = claim feito e envio agendado (ou feito).
 */
export async function handleWeeklyReportButton(
  deps: DeliveryDeps,
  rawPhone: string,
  payload: string,
): Promise<'sent' | 'duplicate' | 'nothing'> {
  const phone = digits(rawPhone);
  const tapped = payload.startsWith(WEEKLY_REPORT_BUTTON_PAYLOAD_PREFIX)
    ? payload.slice(WEEKLY_REPORT_BUTTON_PAYLOAD_PREFIX.length)
    : '';
  const week = await deps.latestReadyWeek();
  if (!phone || !week) return 'nothing';
  if (!(await deps.hasDelivery(phone, week))) {
    // Convite de semana antiga: a linha dele prova que é destinatário — manda a mais recente.
    if (!tapped || tapped === week || !(await deps.hasDelivery(phone, tapped))) return 'nothing';
    await deps.ensureDelivery(phone, week);
  }
  if (!(await deps.claimDelivery(phone, week))) return 'duplicate';
  const job = () => deliverWeeklyReports(deps, phone, week);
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
    hasDelivery: async (p, w) => (await getDelivery(pool, p, w)) !== null,
    ensureDelivery: (p, w) => ensureDelivery(pool, p, w),
    claimDelivery: (p, w) => claimDelivery(pool, p, w),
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
