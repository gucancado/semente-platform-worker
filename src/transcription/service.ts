import type { Pool } from 'pg';
import type { EvolutionDeps } from '../evolution/client.js';
import { getBase64FromMediaMessage } from '../evolution/client.js';
import { getNumber } from '../whatsapp/numbers.js';
import { agentsToTrigger } from '../whatsapp/reaction.js';
import { computeScheduledAt } from '../triggers/quiet-hours.js';
import {
  enqueuePendingTrigger, markTranscriptionDone, markTranscriptionRetryOrFail,
  type TranscriptionJob,
} from '../db.js';
import type { TranscriptionProvider } from './provider.js';

export type ProcessDeps = {
  pool: Pool;
  evolution: EvolutionDeps;
  provider: TranscriptionProvider;
  mode: 'off' | 'manual' | 'auto';
  maxAttempts: number;
  maxDurationS: number;
  debounceMs: number;
  /** Teto de IDADE (horas) do retry de falha sistêmica — ver error-class.ts. */
  systemicMaxAgeH?: number;
  /** Chamado quando a falha foi do AMBIENTE (não do áudio). O poller usa pra
   *  abrir o circuit breaker; o CLI ignora. */
  onSystemicFailure?: (error: string) => void;
  r2: {
    putAndVerify: (key: string, body: Buffer, ct: string, bucket?: string) => Promise<void>;
    getObjectBuffer: (key: string, bucket?: string) => Promise<Buffer>;
    presignGet: (key: string, ttl?: number, bucket?: string) => Promise<string>;
    bucket: string;
  };
  log?: { warn: (o: any, m?: string) => void; info: (o: any, m?: string) => void };
};

async function updateMsg(pool: Pool, id: number, fields: Record<string, unknown>) {
  const keys = Object.keys(fields);
  const set = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
  await pool.query(`UPDATE messages SET ${set} WHERE id = $1`, [id, ...keys.map(k => fields[k])]);
}

async function maybeTrigger(deps: ProcessDeps, job: TranscriptionJob) {
  if (deps.mode !== 'auto' || job.direction !== 'inbound' || job.is_group) return;
  const num = await getNumber(deps.pool, job.whatsapp_number_id);
  if (!num || !job.workspace_id) return;
  const agents = await agentsToTrigger(deps.pool, { workspaceId: job.workspace_id, numberId: job.whatsapp_number_id, mode: num.mode });
  for (const agent of agents) {
    const scheduledAt = computeScheduledAt(null, deps.debounceMs);
    await enqueuePendingTrigger({ agent, project: null, identifier: job.identifier, inbox_id: job.inbox_id ?? 0, scheduled_at: scheduledAt });
  }
}

/** Processa 1 job já claimado (attempts bumpado pelo claim). */
export async function processJob(deps: ProcessDeps, job: TranscriptionJob): Promise<void> {
  const { pool } = deps;
  const { rows } = await pool.query<{
    media_duration_s: number | null; media_mime: string | null; workspace_id: string | null;
    transcription_status: string | null; media_status: string | null;
  }>(
    `SELECT media_duration_s, media_mime, workspace_id, transcription_status, media_status FROM messages WHERE id = $1`, [job.message_id]);
  const msg = rows[0];
  // Áudio de grupo chega pelos DOIS monitores: cada um cria um job (único por
  // número+evento) para a MESMA cópia. Quem chegar depois só sai da fila — sem
  // isso o áudio seria transcrito e cobrado duas vezes.
  if (job.is_group && (!msg || msg.transcription_status === 'done' || msg.transcription_status === 'failed')) {
    await markTranscriptionDone(job.id);
    return;
  }
  // Cópia de grupo nasce com media_status='pending' (trilho de mídia); aqui quem
  // guarda o arquivo é a transcrição, então o status acompanha a media_key.
  const mediaStatusField = msg?.media_status != null ? { media_status: 'stored' } : {};
  const durationS = msg?.media_duration_s ?? null;
  const mime = msg?.media_mime ?? 'audio/ogg';
  const key = `whatsapp-audio/${job.workspace_id ?? 'na'}/${job.whatsapp_number_id}/${job.message_id}.ogg`;

  // `fireTrigger` decide o disparo DEPOIS do try/catch — nunca dentro dele, pra
  // que uma falha do maybeTrigger (erro transitório de DB em auto) não caia no
  // catch e reverta o job já concluído, clobberando a transcrição boa.
  let fireTrigger = false;
  try {
    // 1) download — base64 vazio é retryable (mídia ainda não descriptografada)
    const media = await getBase64FromMediaMessage(deps.evolution, job.instance, job.raw_envelope);
    if (!media.base64) throw new Error('evolution base64 vazio (mídia não pronta)');

    // 2) cap de duração — sobe o .ogg (pra ouvir) mas não transcreve. Terminal
    // (sem trigger — spec §4.6 passo 2 "Sai"; se quiser destravar o lead em áudio
    // longo, mover pro fireTrigger — decisão do owner).
    const buf = Buffer.from(media.base64, 'base64');
    if (durationS && durationS > deps.maxDurationS) {
      await deps.r2.putAndVerify(key, buf, mime, deps.r2.bucket);
      await updateMsg(pool, job.message_id, { media_key: key, media_mime: mime, ...mediaStatusField, transcription_status: 'failed', text: '[áudio longo — não transcrito]' });
      await markTranscriptionDone(job.id); // tira da fila; status da msg = failed
      return;
    }

    // 3) upload + grava media_key ANTES do ASR (falha do ASR ainda deixa áudio ouvível)
    await deps.r2.putAndVerify(key, buf, mime, deps.r2.bucket);
    await updateMsg(pool, job.message_id, { media_key: key, media_mime: mime, ...mediaStatusField });

    // 4) transcreve
    const t = await deps.provider.transcribe(buf, { mime: media.mimetype ?? mime, durationS });
    const text = t.text.trim() || '[áudio sem fala reconhecível]';

    // 5) transcrição + custo + done numa ÚNICA transação (atômico — crash entre
    // as escritas não deixa métrica duplicada nem job done sem transcrição).
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`UPDATE messages SET text=$2, transcription_status='done' WHERE id=$1`, [job.message_id, text]);
      await client.query(
        `INSERT INTO llm_metrics (agent, message_id, task, provider, model, cost_usd, workspace_id, whatsapp_number_id)
         SELECT 'transcription', m.id, 'transcribe', 'openai', $2, $3, m.workspace_id, m.whatsapp_number_id
           FROM messages m WHERE m.id = $1`,
        [job.message_id, t.model, t.costUsd]);
      await client.query(
        `UPDATE transcription_jobs SET status='done', raw_envelope='{}'::jsonb, last_error=NULL, updated_at=NOW() WHERE id=$1`,
        [job.id]);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }

    fireTrigger = true;
  } catch (err) {
    const msgErr = (err as Error).message;
    const res = await markTranscriptionRetryOrFail(job.id, job.attempts, deps.maxAttempts, msgErr, {
      createdAt: job.created_at,
      systemicMaxAgeH: deps.systemicMaxAgeH,
    });
    deps.log?.warn({ jobId: job.id, err: msgErr, retried: res.retried, systemic: res.systemic }, 'transcription job falhou');
    // Falha do AMBIENTE: avisa o poller pra pausar a fila inteira (breaker). Sem
    // isso, um provedor fora do ar recebe uma rajada de batches por minuto e cada
    // job volta em 15min só pra tomar o mesmo erro.
    if (res.systemic) deps.onSystemicFailure?.(msgErr);
    if (!res.retried) {
      await updateMsg(pool, job.message_id, { transcription_status: 'failed', text: '[áudio — transcrição indisponível]' });
      // Cópia de grupo sem arquivo guardado: o painel não pode ficar em "baixando…".
      if (msg?.media_status != null) {
        await pool.query(`UPDATE messages SET media_status = 'failed' WHERE id = $1 AND media_key IS NULL`, [job.message_id]);
      }
      fireTrigger = true; // falha terminal: dispara mesmo assim, não travar o lead
    }
  }

  // 6) trigger FORA do try (só auto+inbound+não-grupo). Falha aqui é logada e
  // NÃO reabre o job — o job já está done/failed de forma durável.
  if (fireTrigger) {
    try {
      await maybeTrigger(deps, job);
    } catch (err) {
      deps.log?.warn({ jobId: job.id, err: (err as Error).message }, 'maybeTrigger falhou — job intacto');
    }
  }
}
