/**
 * src/whatsapp/auto-loss.ts
 *
 * CRM WhatsApp v3 — Fase B, Task B2: job de AUTO-PERDA por inatividade. A cada
 * ciclo (~1h), varre os workspaces com `auto_loss_days` configurado (NULL —
 * incluindo workspace sem row, já que `getOrCreateSettings` nunca é chamado
 * aqui — fica de fora, a própria SQL de settings filtra) por oportunidades
 * `em_andamento` cuja última atividade já passou de `auto_loss_days`.
 *
 * "Última atividade" = GREATEST(MAX(messages.created_at) do par, created_at da
 * própria opp, `pipeline_since` do workspace). O GREATEST de 3 termos cobre 2
 * casos sutis:
 *   - uma opp criada manualmente numa conversa já dormente ganha a janela cheia
 *     a partir da PRÓPRIA criação, não do histórico velho do par — senão
 *     nasceria "auto-perdível" no minuto seguinte;
 *   - TODA opp (incl. as ~444 migradas da v1, cujo `created_at` é o
 *     `thread.updated_at` HISTÓRICO da era pré-CRM) ganha a janela cheia de
 *     `auto_loss_days` contada a partir do `pipeline_since` (cutover) — sem
 *     esse piso, o 1º tick pós-deploy fecharia em massa toda opp legada inativa
 *     há >7d, com motivo FALSO (`lead_nao_respondeu`), já que `created_at`
 *     sozinho é antigo demais (achado do review whole-phase). Com o piso, o
 *     legado inativo fecha naturalmente só depois de `pipeline_since + auto_loss_days`
 *     — comportamento desejado, não um bug.
 * Candidato também exige `is_lead IS DISTINCT FROM FALSE` (join com
 * whatsapp_thread_meta) — mesma simetria do poller de criação (B1): uma opp
 * órfã numa thread explicitamente not_lead não devia virar "perda" com motivo
 * (a thread já foi triada como não-lead por outro caminho).
 *
 * NÚMERO FORA DO AR pausa o sweep das conversas dele (`disconnected_since` preenchido
 * e número não removido): sem captura, silêncio não é inatividade. Na volta, a janela
 * recomeça do fim da queda (4º termo do GREATEST, `back_at`). Só conta queda de ≥24h com
 * reason='connection_update': as de 'store_stale'/'quiet' são suspeita do vigia, e em
 * 2026-12-07 tinham centenas de mensagens chegando no meio — usá-las congelaria o funil.
 *
 * Motivo da perda (spec §6): quem ficou devendo resposta, lido do fim da conversa por
 * `lossReasonForTail` (loss-attribution.ts) — par sem mensagem → lead_nao_respondeu.
 *
 * Fecha 1 a 1 via patchOpportunityGuarded (lock da conversa + kernel + eventos,
 * changedBy='system') com um GUARD avaliado DENTRO do lock, depois do re-read e
 * ANTES de qualquer escrita — fecha a janela entre o SELECT de candidatos (fora
 * do lock) e o momento em que o patch toma o lock, onde o mundo pode ter mudado:
 *   (a) status deixou de ser 'em_andamento' — um humano marcou ganho (ou já
 *       fechou/reabriu) nesse meio-tempo. SEM o guard, `applyOppPatchV3` aceita
 *       ganho→perdido (não seta isQualified, então não bate no invariante
 *       desqualificar_ganho) e o sweep clobberaria uma venda real — resetando
 *       closed_at e sem qualquer auto-cura. O guard mata isso na raiz: só
 *       prossegue se `current.status === 'em_andamento'`.
 *   (b) o par deixou de estar inativo — uma mensagem nova chegou depois do
 *       SELECT de candidatos. O guard RE-EXECUTA a checagem de inatividade
 *       (MAX(messages.created_at) fresco, não o `last_activity` já calculado
 *       pelo SELECT de candidatos) sob o mesmo lock que vai escrever.
 * Guard `false` → `{ok:false, error:'conflict'}`, SEM escrever nada — loga
 * `console.info` (não é erro, é o guard funcionando) e segue pro próximo
 * candidato. `{ok:false, error:'not_found'}` (opp sumiu de vez) loga warn e
 * segue igual — best-effort, nunca aborta o workspace nem o ciclo.
 *
 * Idempotente: opp fechada deixa de ser `em_andamento`, então some da query de
 * candidatos no próximo sweep — rodar N vezes/dia é inócuo.
 *
 * Módulo PURO no sentido de imports: só tipos de 'pg' + opportunities.ts (kernel
 * + lock) + opportunity-core.ts (tipo OppStateV3) + auto-reply.ts e
 * loss-attribution.ts (puros) — nenhum deles importa config.js/env de servidor, então
 * tests/auto-loss.test.ts roda local sem DATABASE_URL (mesmo molde de
 * opportunity-pipeline.ts, Fase B Task B1).
 */
import type { Pool, PoolClient } from 'pg';
import { patchOpportunityGuarded, type PatchGuard } from './opportunities.js';
import type { OppStateV3 } from './opportunity-core.js';
import { autoReplySql } from './auto-reply.js';
import { lossReasonForTail, type TailMessage } from './loss-attribution.js';

const DEFAULT_INTERVAL_MS = 60 * 60_000; // 1h

/**
 * Resolve o intervalo do poller: o param explícito (`intervalMs`) sempre vence;
 * senão lê `CRM_AUTOLOSS_POLL_MS` direto de `process.env` (SEM config.js — ver
 * nota de pureza acima); ausente/vazio/inválido (não-numérico, <=0) cai no
 * default de 1h.
 */
export function resolveAutoLossPollIntervalMs(explicit?: number): number {
  if (explicit !== undefined) return explicit;
  const raw = process.env.CRM_AUTOLOSS_POLL_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_INTERVAL_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_INTERVAL_MS;
}

// Candidatos: opps em_andamento cuja última atividade (GREATEST entre a última
// mensagem do par, o created_at da própria opp, o pipeline_since do workspace — o piso
// que impede o fechamento em massa do legado v1 — e a volta da última queda real do
// número; GREATEST ignora NULL) já passou de auto_loss_days, numa thread que não é
// explicitamente not_lead (simetria com o poller B1). $1 = workspace_id,
// $2 = auto_loss_days, $3 = pipeline_since, $4 = ai_engine_enabled do workspace. Traz
// o.created_at e back_at crus (além do last_activity já combinado) pra o guard do patch
// poder re-checar a inatividade sob o lock.
//
// Não-triada (is_lead NULL, cobre "sem row") num workspace com IA só fica protegida
// enquanto a IA AINDA VAI LÊ-LA — mesmo predicado de pendência do PENDING_SQL
// (ai-judgment-runner.ts), com o mesmo date_trunc ms×µs. Antes a proteção era
// incondicional: conversa que a IA leu e deixou indefinida não saía nunca, porque ela
// só é relida com mensagem nova (48 paradas num número só em 2026-12-07). O COALESCE
// FALSE cobre o par sem mensagem, que a IA nunca lê.
const CANDIDATES_SQL = `
  SELECT o.id, o.whatsapp_number_id, o.identifier, o.created_at, outage.back_at,
         GREATEST(COALESCE(last.max_at, 'epoch'::timestamptz), o.created_at, $3::timestamptz, outage.back_at) AS last_activity
    FROM whatsapp_opportunities o
    JOIN whatsapp_numbers n ON n.id = o.whatsapp_number_id
    LEFT JOIN whatsapp_thread_meta tm
      ON tm.whatsapp_number_id = o.whatsapp_number_id AND tm.identifier = o.identifier
    LEFT JOIN LATERAL (
      SELECT MAX(m.created_at) AS max_at
        FROM messages m
       WHERE m.whatsapp_number_id = o.whatsapp_number_id AND m.identifier = o.identifier
    ) last ON TRUE
    LEFT JOIN LATERAL (
      SELECT MAX(jj.input_last_message_at) AS watermark
        FROM whatsapp_ai_judgments jj
       WHERE jj.whatsapp_number_id = o.whatsapp_number_id AND jj.identifier = o.identifier
    ) j ON TRUE
    LEFT JOIN LATERAL (
      SELECT MAX(io.ended_at) AS back_at
        FROM instance_outages io
       WHERE io.number_id = o.whatsapp_number_id AND io.reason = 'connection_update'
         AND io.ended_at - io.started_at >= INTERVAL '24 hours'
    ) outage ON TRUE
   WHERE o.workspace_id = $1 AND o.status = 'em_andamento'
     AND (tm.is_lead IS DISTINCT FROM FALSE)
     AND NOT (n.removed_at IS NULL AND n.disconnected_since IS NOT NULL)
     AND NOT ($4::boolean AND tm.is_lead IS NULL
              AND COALESCE(date_trunc('milliseconds', last.max_at) > COALESCE(j.watermark, $3::timestamptz), FALSE))
     AND GREATEST(COALESCE(last.max_at, 'epoch'::timestamptz), o.created_at, $3::timestamptz, outage.back_at) < NOW() - make_interval(days => $2)`;

// Fim da conversa, mais nova primeiro. 15 basta: só se atravessa saudação e cortesia.
//
// Saudação automática = resposta em <5 s (autoReplySql) que também ABRE a conversa (sem
// mensagem nossa antes; 1 min de folga pra saudação em vários balões). Só o critério dos
// 5 s pegava resposta de gente no meio da conversa — preço, "de nada", tabela de quartos
// — e transformava lead que sumiu em atendente que não respondeu (medido em 2026-12-07).
const TAIL_SQL = `/* auto-loss:tail */
  SELECT m.direction, m.text, m.kind,
         (${autoReplySql('m')} AND NOT EXISTS (
           SELECT 1 FROM messages p
            WHERE p.whatsapp_number_id = m.whatsapp_number_id AND p.identifier = m.identifier
              AND p.direction = 'outbound' AND p.created_at < m.created_at - INTERVAL '1 minute')) AS auto_reply
    FROM messages m
   WHERE m.whatsapp_number_id = $1 AND m.identifier = $2
   ORDER BY m.created_at DESC, m.id DESC
   LIMIT 15`;

async function fetchTail(pool: Pool, numberId: number, identifier: string): Promise<TailMessage[]> {
  const { rows } = await pool.query(TAIL_SQL, [numberId, identifier]);
  return rows.map((r: any) => ({
    direction: String(r.direction), text: String(r.text ?? ''), kind: String(r.kind ?? 'text'), autoReply: r.auto_reply === true,
  }));
}

/**
 * Guard do patch de auto-perda (roda DENTRO do lock, depois do re-read, antes de
 * qualquer escrita — ver doc do módulo, itens (a)/(b)). `createdAt`/`pipelineSince`/
 * `backAt`/`autoLossDays` vêm do SELECT de candidatos e das settings do workspace (fora do
 * lock); o guard usa `createdAt`/`pipelineSince` (imutáveis) mas RE-LÊ
 * `MAX(messages.created_at)` fresco — é exatamente essa releitura que pega uma
 * mensagem nova chegada depois do SELECT de candidatos. Repete o MESMO GREATEST
 * de 4 termos da CANDIDATES_SQL (mesmos pisos), senão o guard e
 * o critério de candidatura divergiriam.
 */
function autoLossGuard(ctx: { numberId: number; identifier: string; createdAt: unknown; pipelineSince: unknown; backAt: unknown; autoLossDays: number }): PatchGuard {
  return async (client: PoolClient, current: OppStateV3): Promise<boolean> => {
    if (current.status !== 'em_andamento') return false; // (a) humano já fechou diferente (ex.: ganho)
    const { rows } = await client.query(
      `SELECT GREATEST(COALESCE((SELECT MAX(m.created_at) FROM messages m
          WHERE m.whatsapp_number_id = $1 AND m.identifier = $2), 'epoch'::timestamptz), $3::timestamptz, $4::timestamptz, $6::timestamptz)
         < NOW() - make_interval(days => $5) AS still_stale`,
      [ctx.numberId, ctx.identifier, ctx.createdAt, ctx.pipelineSince, ctx.autoLossDays, ctx.backAt ?? null],
    );
    return rows[0]?.still_stale === true; // (b) segue inativo mesmo com leitura fresca
  };
}

/**
 * 1 ciclo do sweep de auto-perda. Best-effort: erro na query de candidatos de
 * um workspace loga warn e passa pro próximo; um patch individual que volta
 * `{ok:false, error:'not_found'}` loga warn e segue pros demais candidatos —
 * nunca lança, então um workspace/opp com problema não impede os demais. Um
 * patch que volta `{ok:false, error:'conflict'}` (guard recusou — deixou de ser
 * candidata entre o SELECT e o lock) loga info (é o guard funcionando, não um
 * erro) e segue.
 */
export async function runAutoLossSweep(pool: Pool): Promise<{ closed: number }> {
  let closed = 0;
  const { rows: workspaces } = await pool.query(
    `SELECT workspace_id, auto_loss_days, pipeline_since, ai_engine_enabled FROM whatsapp_workspace_settings WHERE auto_loss_days IS NOT NULL`,
  );
  for (const row of workspaces) {
    const workspaceId = String(row.workspace_id);
    const autoLossDays = Number(row.auto_loss_days);
    const pipelineSince = row.pipeline_since;
    const aiEngineEnabled = row.ai_engine_enabled === true;
    try {
      const { rows: candidates } = await pool.query(CANDIDATES_SQL, [workspaceId, autoLossDays, pipelineSince, aiEngineEnabled]);
      for (const c of candidates) {
        const opportunityId = Number(c.id);
        const numberId = Number(c.whatsapp_number_id);
        const identifier = String(c.identifier);
        const lossReason = lossReasonForTail(await fetchTail(pool, numberId, identifier));
        const guard = autoLossGuard({ numberId, identifier, createdAt: c.created_at, pipelineSince, backAt: c.back_at, autoLossDays });
        const result = await patchOpportunityGuarded(pool, opportunityId, { status: 'perdido', lossReason }, 'system', guard);
        if (result.ok) closed++;
        else if (result.error === 'conflict') console.info(`[auto-loss] opp ${opportunityId} deixou de ser candidata (workspace ${workspaceId}) — segue`);
        else console.warn(`[auto-loss] falha ao fechar opp ${opportunityId} (workspace ${workspaceId}): ${result.error}`);
      }
    } catch (err) {
      console.warn(`[auto-loss] sweep falhou pro workspace ${workspaceId}:`, (err as Error).message);
    }
  }
  return { closed };
}

/**
 * Poller (setInterval + flag in-flight — mesmo molde de opportunity-pipeline.ts,
 * Fase B Task B1): default 1h, override via `CRM_AUTOLOSS_POLL_MS` ou o param
 * `intervalMs`. Um ciclo em andamento bloqueia o tick seguinte (nunca 2 sweeps
 * concorrentes).
 */
export function startAutoLossPoller(pool: Pool, intervalMs?: number): NodeJS.Timeout {
  const ms = resolveAutoLossPollIntervalMs(intervalMs);
  let running = false;
  return setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await runAutoLossSweep(pool);
    } catch (err) {
      console.error('[auto-loss] ciclo do poller de auto-perda falhou:', (err as Error).message);
    } finally {
      running = false;
    }
  }, ms);
}
