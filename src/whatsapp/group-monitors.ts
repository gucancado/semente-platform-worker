// src/whatsapp/group-monitors.ts
// Slots "Monitor de grupos A/B" (mig 072). Toda instância de slot alimenta o
// escopo do monitor (messages.agent = MONITOR_AGENT).
import type { Pool } from 'pg';

/** Chave interna do escopo do monitor. Não renomear: os grupos e o histórico vivem nela. */
export const MONITOR_AGENT = 'saturno';
export type MonitorSlot = 'A' | 'B';
/** keepDms (mig 073): o monitor também é número de atendimento — DM segue o fluxo normal. */
export type GroupMonitor = { slot: MonitorSlot; instance: string; phone: string; keepDms?: boolean };

const TTL_MS = 30_000;
let cache: { at: number; value: GroupMonitor[] } | null = null;
let lastGood: GroupMonitor[] | null = null;

export function monitorLabel(slot: MonitorSlot): string {
  return `Monitor de grupos ${slot}`;
}

export function invalidateMonitors(): void {
  cache = null;
  lastGood = null;
}

/** Caminho quente do webhook: cache 30s. Falha de leitura NUNCA lança: devolve o
 *  último valor bom ou [] (o ingest segue como antes da feature). */
export async function loadMonitors(pool: Pool, now: () => number = Date.now): Promise<GroupMonitor[]> {
  const t = now();
  if (cache && t - cache.at < TTL_MS) return cache.value;
  try {
    const { rows } = await pool.query(`SELECT slot, instance, phone, keep_dms FROM group_monitors ORDER BY slot`);
    const value = rows.map((r: any) => ({ slot: r.slot as MonitorSlot, instance: String(r.instance), phone: String(r.phone), keepDms: r.keep_dms === true }));
    cache = { at: t, value };
    lastGood = value;
    return value;
  } catch {
    const value = lastGood ?? [];
    cache = { at: t, value };
    return value;
  }
}

/**
 * Instâncias Evolution que respondem por um escopo 'agent' (roster, avatares,
 * convite). Para o monitor são os slots A/B — a instância 'saturno' saiu de
 * cena em 2026-10-19 (chip cancelado), e o nome do agent deixou de ser nome
 * de instância. Ordem: slots conectados primeiro, depois por slot. Sem slot
 * nenhum, cai no nome do agent (comportamento antigo).
 */
export function orderMonitorInstances(monitors: GroupMonitor[], connected: Set<string>): string[] {
  return [...monitors]
    .sort((a, b) => Number(connected.has(b.instance)) - Number(connected.has(a.instance)) || a.slot.localeCompare(b.slot))
    .map((m) => m.instance);
}

export async function instancesForAgent(pool: Pool, agent: string): Promise<string[]> {
  if (agent !== MONITOR_AGENT) return [agent];
  const monitors = await loadMonitors(pool);
  if (monitors.length === 0) return [agent];
  let connected = new Set<string>();
  try {
    const { rows } = await pool.query(
      `SELECT evolution_instance FROM whatsapp_numbers
        WHERE evolution_instance = ANY($1::text[]) AND removed_at IS NULL AND status = 'connected'`,
      [monitors.map((m) => m.instance)],
    );
    connected = new Set(rows.map((r: any) => String(r.evolution_instance)));
  } catch { /* sem status: só a ordem por slot */ }
  return orderMonitorInstances(monitors, connected);
}

export function monitorForInstance(monitors: GroupMonitor[], instance: string): GroupMonitor | null {
  return monitors.find((m) => m.instance === instance) ?? null;
}

export type MonitorIngestPlan = 'drop_dm' | 'copy' | 'none';

/** `hasMedia` = mídia que o plano de grupo mandou gravar (mensagem sem texto também é copiada). */
export function planMonitorIngest(p: { isMonitor: boolean; isGroup: boolean; hasMonitorRow: boolean; hasText: boolean; hasMedia?: boolean; keepDms?: boolean }): MonitorIngestPlan {
  if (!p.isMonitor) return 'none';
  if (!p.isGroup) return p.keepDms ? 'none' : 'drop_dm';
  return p.hasMonitorRow && (p.hasText || !!p.hasMedia) ? 'copy' : 'none';
}

/** Campos de mídia da cópia (grupo com WHATSAPP_MEDIA_GROUPS=on). Ausente = texto puro. */
export type MonitorCopyMedia = {
  kind: string; mime: string | null; durationS: number | null; sizeBytes: number | null; filename: string | null; status: string;
  /** 'pending' quando o áudio vai pra fila de transcrição (groupMediaQueue). */
  transcriptionStatus?: 'pending' | null;
};

export type MonitorCopyRow = {
  agent: string; channel: string; identifier: string; author: string | null; text: string; evolution_event_id: string;
  media?: MonitorCopyMedia;
};

export function buildMonitorCopy(p: { channel: string; identifier: string; author: string | null; text: string; eventId: string; monitorPhone: string; media?: MonitorCopyMedia }): MonitorCopyRow {
  return {
    agent: MONITOR_AGENT,
    channel: p.channel,
    identifier: p.identifier,
    // Mensagem enviada pelo próprio aparelho (fromMe) costuma vir sem author.
    author: p.author ?? p.monitorPhone,
    text: p.text,
    evolution_event_id: p.eventId,
    ...(p.media ? { media: p.media } : {}),
  };
}

export async function hasMonitorGroupRow(pool: Pool, jid: string): Promise<boolean> {
  const { rows } = await pool.query(`SELECT 1 FROM whatsapp_groups WHERE agent = $1 AND jid = $2 LIMIT 1`, [MONITOR_AGENT, jid]);
  return rows.length > 0;
}

/** Dedup pelo índice uq_messages_inbound_event (agent, evolution_event_id): quem
 *  chegar primeiro fica; os demais caem no DO NOTHING.
 *
 *  `id` vem também na reentrega (SELECT da linha que já existe): a fila de download
 *  da mídia precisa dele quando a 1ª entrega gravou a cópia e caiu antes do job, e
 *  quando o OUTRO monitor entrega o mesmo evento (o job dele é a redundância). */
export async function insertMonitorCopy(pool: Pool, row: MonitorCopyRow): Promise<{ inserted: boolean; id: number | null }> {
  const m = row.media;
  const { rows } = await pool.query(
    `INSERT INTO messages (agent, project, channel, identifier, author, direction, text, evolution_event_id,
                           whatsapp_number_id, workspace_id, ingest_source,
                           kind, media_mime, media_duration_s, media_size_bytes, media_filename, media_status,
                           transcription_status)
     VALUES ($1, NULL, $2, $3, $4, 'inbound', $5, $6, NULL, NULL, 'backup',
             COALESCE($7, 'text'), $8, $9, $10, $11, $12, $13)
     ON CONFLICT (agent, evolution_event_id)
       WHERE direction = 'inbound' AND evolution_event_id IS NOT NULL
       DO NOTHING
     RETURNING id`,
    [row.agent, row.channel, row.identifier, row.author, row.text, row.evolution_event_id,
      m?.kind ?? null, m?.mime ?? null, m?.durationS ?? null, m?.sizeBytes ?? null, m?.filename ?? null, m?.status ?? null,
      m?.transcriptionStatus ?? null],
  );
  if (rows[0]) return { inserted: true, id: Number(rows[0].id) };
  if (!m) return { inserted: false, id: null };
  const existing = await pool.query(
    `SELECT id FROM messages WHERE agent = $1 AND evolution_event_id = $2 AND direction = 'inbound' LIMIT 1`,
    [row.agent, row.evolution_event_id],
  );
  return { inserted: false, id: existing.rows[0] ? Number(existing.rows[0].id) : null };
}
