import type { Pool } from 'pg';

/**
 * Última mensagem que o WORKER recebeu ao vivo (webhook) pelo número desta
 * instância. É prova de vida da sessão mais forte que o store da Evolution:
 * medido em 2026-12-11, o store de três números saudáveis parou de gravar por
 * quase um dia enquanto o webhook seguia entregando — e a sonda, que só lia o
 * store, abriu queda falsa e mandou link de reconexão a quem estava no ar.
 *
 * - Só `inbound` + `ingest_source='live'`: recebida pelo socket e entregue pelo
 *   webhook. Backfill, cópia de monitor e envio do próprio worker não provam
 *   que a sessão recebe.
 * - O tráfego do nosso número Cloud (aviso de queda, sonda) nunca entra em
 *   `messages` (porta own-cloud do webhook), então não "cura" o episódio que
 *   ele mesmo anuncia.
 * - `created_at` de mensagem live é a hora da recepção no worker.
 * - Instância sem linha em `whatsapp_numbers` (sistema) → null.
 */
export async function latestLiveInboundTs(pool: Pick<Pool, 'query'>, instance: string): Promise<Date | null> {
  const { rows } = await pool.query(
    `SELECT MAX(m.created_at) AS ts
       FROM messages m
      WHERE m.whatsapp_number_id = (SELECT id FROM whatsapp_numbers WHERE evolution_instance = $1)
        AND m.direction = 'inbound'
        AND COALESCE(m.ingest_source, 'live') = 'live'
        AND m.created_at > NOW() - INTERVAL '30 days'`,
    [instance],
  );
  const ts = rows[0]?.ts;
  return ts ? new Date(ts) : null;
}

/** O mais recente dos dois; null só quando ambos são null. */
export function laterOf(a: Date | null, b: Date | null): Date | null {
  if (!a) return b;
  if (!b) return a;
  return a.getTime() >= b.getTime() ? a : b;
}
