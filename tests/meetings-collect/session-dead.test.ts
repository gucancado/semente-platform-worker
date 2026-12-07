import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import Fastify from 'fastify';
import { processCollectedMeeting, type MeetingsCollectDeps } from '../../src/meetings-collect/service.js';
import { registerBotSessionDeadRoute } from '../../src/meetings-recover/routes.js';

// Queda da sessão Google percebida na própria tentativa (incidente 02/12/2026).

const NOW = new Date('2026-12-02T18:59:05Z');
const STARTED = new Date('2026-12-02T18:58:08Z');
const row = (over: Record<string, unknown> = {}) => ({
  id: 'r1', meet_code: 'fkq-hpse-vwi', vexa_meeting_id: 1092, workspace_id: 'ws', status: 'collecting',
  failure_reason: null, requested_by: 'u', last_segment_at: null, episode_id: null, title: 'FXN',
  queue_expires_at: new Date('2026-12-02T20:00:00Z'), started_at: STARTED, created_at: STARTED, updated_at: STARTED,
  vexa_status: null, status_log: [], ...over,
}) as any;

/** Pool falso que guarda o status da única row, para a fila enxergar o reenvio. */
function harness(session: (() => Promise<Array<{ status: string; since: string | null }>>) | undefined, r: any) {
  const sent: string[] = []; const updates: Array<{ sql: string; params: unknown[] }> = [];
  let status: string = r.status;
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith('UPDATE collected_meetings')) {
        updates.push({ sql, params });
        if (/ status = \$2/.test(sql)) status = params[1] as string;
        return { rows: [] };
      }
      if (sql.includes('count(*)')) return { rows: [{ n: status === 'collecting' ? '1' : '0' }] };
      if (sql.includes("status = 'queued'")) return { rows: status === 'queued' ? [{ ...r, status }] : [] };
      return { rows: [] };
    },
  };
  const deps: MeetingsCollectDeps = {
    pool: pool as any,
    vexa: {
      sendBot: async (code: string) => { sent.push(code); return { id: 1093 } as any; },
      getTranscript: async () => ({ id: 1092, status: 'failed', segments: [], data: {} }) as any,
      stopBot: async () => {},
    },
    putAndVerify: async () => {}, insertEpisode: (async () => ({ id: 1 })) as any,
    inactivityStopMin: 10, admissionTimeoutMin: 20, botName: 'b', maxConcurrent: 2, queueMaxWaitMin: 120,
    now: () => NOW, ...(session ? { botSessions: session } : {}),
  };
  return { deps, sent, updates, status: () => status };
}
const fellAt = (iso: string) => async () => [{ status: 'disconnected', since: iso }];

test('sessão caiu durante a tentativa: reenvia o bot na mesma coleta, sem marcar falha', async () => {
  const h = harness(fellAt('2026-12-02T18:58:54Z'), row());
  await processCollectedMeeting(h.deps, row());
  assert.deepEqual(h.sent, ['fkq-hpse-vwi']);
  assert.equal(h.status(), 'collecting');
  assert.equal(h.updates.some((u) => u.params.includes('vexa_failed')), false);
});

test('reserva: A já caída antes e a B cai nesta tentativa também reenvia', async () => {
  const h = harness(async () => [
    { status: 'disconnected', since: '2026-12-02T18:00:00Z' }, { status: 'disconnected', since: '2026-12-02T18:58:54Z' },
  ], row());
  await processCollectedMeeting(h.deps, row());
  assert.deepEqual(h.sent, ['fkq-hpse-vwi']);
});

for (const [nome, session, r] of [
  ['queda ANTERIOR ao envio (já era convidado): não entra em laço', fellAt('2026-12-02T18:00:00Z'), row()],
  ['sessão conectada (sala sem botão de entrar)', async () => [{ status: 'connected', since: '2026-12-02T18:58:54Z' }], row()],
  ['parada pedida por alguém', fellAt('2026-12-02T18:58:54Z'), row({ status: 'stopping' })],
  ['janela da reunião vencida', fellAt('2026-12-02T18:58:54Z'), row({ queue_expires_at: new Date('2026-12-02T18:59:00Z') })],
  ['estado ilegível', async () => { throw new Error('db'); }, row()],
  ['sem botSessions', undefined, row()],
] as const) {
  test(`vexa_failed como antes: ${nome}`, async () => {
    const h = harness(session as any, r);
    await processCollectedMeeting(h.deps, r);
    assert.deepEqual(h.sent, []);
    assert.equal(h.status(), 'failed');
    assert.ok(h.updates.some((u) => u.params.includes('vexa_failed')));
  });
}

test('rota: exige token e só aceita disarmed booleano', async () => {
  const calls: unknown[][] = [];
  const app = Fastify();
  registerBotSessionDeadRoute(app, { pool: { query: async (_s: string, p: unknown[]) => { calls.push(p); return { rowCount: 1, rows: [] }; } } as any, token: 't0k' });
  const post = (headers: Record<string, string>, payload: object) => app.inject({ method: 'POST', url: '/meetings-collect/bot-session-dead', headers, payload });
  assert.equal((await post({}, {})).statusCode, 401);
  assert.equal(calls.length, 0);
  const ok = await post({ 'x-speaker-token': 't0k' }, { meeting_id: 1092, disarmed: true });
  assert.deepEqual(ok.json(), { ok: true, fell: true });
  await post({ 'x-speaker-token': 't0k' }, { meeting_id: 'x', disarmed: 'true' });
  assert.equal((await post({ 'x-speaker-token': 't0k' }, { disarmed: true, account: 'B' })).statusCode, 200);
  assert.equal((await post({ 'x-speaker-token': 't0k' }, { disarmed: true, account: 'C' })).statusCode, 400);
  // [disarmed, id da linha]: sem `account` é a A (bot com o guard antigo).
  assert.deepEqual(calls.map((c) => [c[0], c[3]]), [[true, 1], [false, 1], [true, 2]]);
  await app.close();
});

// ---- preload do bot, rodado de verdade num processo Node ----
const L401 = '[page-console:error] Failed to load resource: the server responded with a status of 401 ()';
const NOJOIN = '{"level":"info","msg":"Screenshot: No join button found after 30s"}';

async function runBot(o: { lines: string[]; authenticated?: boolean; relogin?: boolean; url?: string; account?: string }) {
  const dir = mkdtempSync(join(tmpdir(), 'guard-'));
  const sentinel = join(dir, '.beeads-logged-in');
  writeFileSync(sentinel, 'login-1');
  const got: any[] = [];
  const srv = createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => { got.push({ token: req.headers['x-speaker-token'], body: JSON.parse(b) }); res.end('{}'); });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const body = `const fs=require('fs');${o.relogin ? `fs.writeFileSync(${JSON.stringify(sentinel)},'login-2');` : ''}`
    + `for(const l of ${JSON.stringify(o.lines)})console.log(l);console.log('FIM');`;
  const guard = pathToFileURL(resolve('ops/vexa/session-guard.mjs')).href;
  const p = spawn(process.execPath, ['--import', guard, '-e', body], {
    env: {
      ...process.env, NODE_OPTIONS: '', VEXA_LOCAL_PROFILE_DIR: dir, BEEADS_SPEAKER_TOKEN: 't0k', BEEADS_ACCOUNT: o.account ?? '',
      BEEADS_SESSION_URL: o.url ?? `http://127.0.0.1:${(srv.address() as any).port}/`,
      VEXA_BOT_CONFIG: JSON.stringify({ authenticated: o.authenticated ?? true, meeting_id: 1092 }),
    },
  });
  let out = ''; p.stdout.on('data', (c) => { out += c; });
  const code = await new Promise((r) => p.on('close', r));
  srv.close();
  const armed = existsSync(sentinel);
  rmSync(dir, { recursive: true, force: true });
  return { code, out, armed, got };
}

test('guard: 401 + sem botão desarma e avisa uma vez, sem derrubar o bot', async () => {
  const r = await runBot({ lines: [L401, NOJOIN, NOJOIN] });
  assert.equal(r.code, 0);
  assert.match(r.out, /FIM/);
  assert.equal(r.armed, false);
  assert.deepEqual(r.got, [{ token: 't0k', body: { meeting_id: 1092, disarmed: true, account: 'A' } }]);
});

test('guard: na conta reserva avisa a queda da B', async () => {
  const r = await runBot({ lines: [L401, NOJOIN], account: 'B' });
  assert.equal(r.armed, false);
  assert.equal(r.got[0].body.account, 'B');
});

test('guard: worker fora do ar ainda desarma', async () => {
  const r = await runBot({ lines: [L401, NOJOIN], url: 'http://127.0.0.1:1/' });
  assert.equal(r.code, 0);
  assert.equal(r.armed, false);
  assert.match(r.out, /aviso=falhou/);
});

for (const [nome, o] of [
  ['sem botão e sem 401 (sala fora do horário)', { lines: [NOJOIN] }],
  ['401 com entrada normal', { lines: [L401, 'already admitted'] }],
  ['bot convidado', { lines: [L401, NOJOIN], authenticated: false }],
  ['login refeito durante a tentativa', { lines: [L401, NOJOIN], relogin: true }],
] as const) {
  test(`guard não dispara: ${nome}`, async () => {
    const r = await runBot(o as any);
    assert.equal(r.armed, true);
    assert.deepEqual(r.got, []);
  });
}
