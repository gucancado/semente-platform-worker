// tests/whatsapp/reconnect-replacement.db.test.ts (server-gated: requer DATABASE_URL + Postgres real)
//
// Sessão IRRECUPERÁVEL na instância do link de reconexão (auditoria 2026-12-11,
// FXN e Bluma RH): a Evolution diz `open`, o socket está fechado, e nem
// restart nem logout funcionam — o link devolvia 502 a quem tentava reconectar.
// Agora o link cria uma instância SUBSTITUTA para o mesmo número; o número só
// migra quando ela conecta com o telefone travado no link.
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { pool } from '../../src/db.js';
import { registerProvisionRoutes } from '../../src/whatsapp/provision-routes.js';
import type { EvolutionDeps } from '../../src/evolution/client.js';
import { createReconnectLink, getProvisionLink, generateLinkToken } from '../../src/whatsapp/provision-links.js';
import { getProvisioning } from '../../src/whatsapp/provisioning.js';
import { handleConnectionEvent } from '../../src/whatsapp/connection-events.js';
import { latestLiveInboundTs } from '../../src/whatsapp/live-traffic.js';

const OLD = 'ws-aaaa1111-old00001';
const PHONE = '+551138084188';
const WS = 'aaaa1111-0000-4000-8000-000000000001';
const H = { 'x-panel-token': 'test-panel', 'x-acting-user': 'u1' };

type Opts = { state?: 'open' | 'close' | 'missing'; socketClosed?: boolean; createFails?: boolean; newState?: 'connecting' | 'open' };
function buildApp(opts: Opts = {}) {
  const calls: string[] = [];
  const evolution: EvolutionDeps = {
    baseUrl: 'http://mock', apiKey: 'k',
    fetch: (async (url: string, init?: any) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      const isOld = url.endsWith(`/${OLD}`);
      if (/\/instance\/connectionState\//.test(url)) {
        if (isOld) {
          if (opts.state === 'missing') return { ok: false, status: 404, json: async () => ({}) } as any;
          return { ok: true, status: 200, json: async () => ({ instance: { state: opts.state ?? 'open' } }) } as any;
        }
        return { ok: true, status: 200, json: async () => ({ instance: { state: opts.newState ?? 'connecting' } }) } as any;
      }
      if (/\/instance\/setPresence\//.test(url) && isOld && opts.socketClosed) {
        return { ok: false, status: 400, json: async () => ({ status: 400, error: 'Bad Request', response: { message: ['Error: Connection Closed'] } }) } as any;
      }
      if (/\/instance\/create/.test(url) && opts.createFails) return { ok: false, status: 500, json: async () => ({}) } as any;
      if (/\/instance\/connect\//.test(url)) return { ok: true, status: 200, json: async () => ({ base64: 'data:image/png;base64,QR', pairingCode: 'ABCD1234' }) } as any;
      return { ok: true, status: 200, json: async () => ({}) } as any;
    }) as any,
  };
  const app = Fastify();
  registerProvisionRoutes(app, { pool, evolution, panelToken: 'test-panel', webhook: { url: 'https://wk/webhook', secret: 'sek' } });
  return { app, calls };
}

async function mkNumber() {
  const { rows } = await pool.query(
    `INSERT INTO whatsapp_numbers (workspace_id, phone, evolution_instance, label, status)
     VALUES ($1, $2, $3, 'Atendimento', 'connected') RETURNING id`,
    [WS, PHONE, OLD],
  );
  return Number(rows[0].id);
}
async function mkLink(workspaceId: string | null = WS, maxClicks = 10) {
  const token = generateLinkToken();
  await createReconnectLink(pool, {
    token, targetInstance: OLD, targetLabel: 'Atendimento', expectedPhone: PHONE,
    workspaceId, createdBy: 'down-notify', maxClicks, ttlDays: 7,
  });
  return token;
}
const post = (app: any, token: string) => app.inject({ method: 'POST', url: `/admin/whatsapp/link/${token}/reconnect`, headers: H });
const openEvent = (instance: string, phone: string | null) => ({
  event: 'connection.update', instance,
  data: { state: 'open', ...(phone ? { wuid: `${phone.replace('+', '')}@s.whatsapp.net` } : {}) },
});

beforeEach(async () => {
  await pool.query('TRUNCATE whatsapp_numbers RESTART IDENTITY CASCADE');
  await pool.query('TRUNCATE whatsapp_provisioning');
  await pool.query('TRUNCATE whatsapp_provision_links');
  await pool.query('TRUNCATE instance_outages RESTART IDENTITY CASCADE');
});
after(() => pool.end());

test('POST com open + socket fechado: cria substituta, aponta o link para ela e NÃO mexe no número', async () => {
  const id = await mkNumber();
  const { app, calls } = buildApp({ socketClosed: true });
  const token = await mkLink();

  const res = await post(app, token);

  assert.equal(res.statusCode, 200, res.body);
  const instance = res.json().instance as string;
  assert.notEqual(instance, OLD);
  assert.match(instance, /^ws-aaaa1111-[0-9a-f]{8}$/);
  assert.ok(calls.some((c) => c.includes('/instance/create')), calls.join(' | '));
  assert.ok(!calls.some((c) => c.includes('/instance/logout/')), 'não tenta logout em socket fechado');
  assert.ok(!calls.some((c) => c.includes('/instance/delete/')), 'nunca deleta a instância do cliente');

  const link = await getProvisionLink(pool, token);
  assert.equal(link?.targetInstance, instance);
  assert.equal(link?.expectedPhone, PHONE);
  assert.equal(link?.status, 'active');
  assert.equal(link?.clicksUsed, 1);
  const prov = await getProvisioning(pool, instance);
  assert.equal(prov?.provisionLinkToken, token);
  assert.equal(prov?.workspaceId, WS);
  const { rows } = await pool.query(`SELECT evolution_instance FROM whatsapp_numbers WHERE id = $1`, [id]);
  assert.equal(rows[0].evolution_instance, OLD, 'o número só migra quando a substituta conectar');

  // 2º clique com a substituta ainda viva: reusa (não cria outra).
  const res2 = await post(app, token);
  assert.equal(res2.statusCode, 200, res2.body);
  assert.equal(res2.json().instance, instance);
  assert.equal(calls.filter((c) => c.includes('/instance/create')).length, 1);
});

test('POST com open + socket fechado em instância de SISTEMA (sem workspace): 502, não consome nem cria', async () => {
  const { app, calls } = buildApp({ socketClosed: true });
  const token = await mkLink(null);

  const res = await post(app, token);

  assert.equal(res.statusCode, 502);
  assert.equal(res.json().error, 'evolution_unavailable');
  assert.ok(!calls.some((c) => c.includes('/instance/create')), calls.join(' | '));
  const link = await getProvisionLink(pool, token);
  assert.equal(link?.status, 'active');
  assert.equal(link?.clicksUsed, 0);
  assert.equal(link?.targetInstance, OLD);
});

test('POST com instância sumida da Evolution (404) e número no workspace: cria substituta', async () => {
  await mkNumber();
  const { app } = buildApp({ state: 'missing' });
  const token = await mkLink();

  const res = await post(app, token);

  assert.equal(res.statusCode, 200, res.body);
  assert.notEqual(res.json().instance, OLD);
});

test('POST: criação da substituta falha → 502, clique devolvido, link segue na instância original', async () => {
  await mkNumber();
  const { app } = buildApp({ socketClosed: true, createFails: true });
  const token = await mkLink();

  const res = await post(app, token);

  assert.equal(res.statusCode, 502);
  const link = await getProvisionLink(pool, token);
  assert.equal(link?.targetInstance, OLD);
  assert.equal(link?.clicksUsed, 0);
  const { rows } = await pool.query(`SELECT COUNT(*)::int AS n FROM whatsapp_provisioning`);
  assert.equal(rows[0].n, 0);
});

test('webhook: substituta conecta com o telefone esperado → número migra com o mesmo id, link consumido, queda fechada', async () => {
  const id = await mkNumber();
  await pool.query(
    `INSERT INTO instance_outages (instance, kind, number_id, started_at, started_at_source, reason, detected_by)
     VALUES ($1, 'number', $2, NOW() - interval '5 days', 'probe', 'quiet', 'probe')`,
    [OLD, id],
  );
  await pool.query(`UPDATE whatsapp_numbers SET down_notify_count = 6, down_notified_at = NOW() WHERE id = $1`, [id]);
  const { app } = buildApp({ socketClosed: true });
  const token = await mkLink();
  const instance = (await post(app, token)).json().instance as string;

  await handleConnectionEvent(pool, openEvent(instance, PHONE));

  const { rows } = await pool.query(`SELECT id, evolution_instance, status, down_notify_count FROM whatsapp_numbers`);
  assert.equal(rows.length, 1, 'não cria número novo');
  assert.equal(Number(rows[0].id), id);
  assert.equal(rows[0].evolution_instance, instance);
  assert.equal(rows[0].status, 'connected');
  assert.equal(rows[0].down_notify_count, 0);
  assert.equal((await getProvisionLink(pool, token))?.status, 'consumed');
  assert.equal(await getProvisioning(pool, instance), null);
  const { rows: out } = await pool.query(`SELECT ended_at FROM instance_outages WHERE instance = $1`, [OLD]);
  assert.ok(out[0].ended_at != null, 'episódio da instância antiga fechado');
});

test('webhook: substituta conecta com OUTRO telefone → link bloqueado, número intocado, nenhum número novo', async () => {
  const id = await mkNumber();
  const { app } = buildApp({ socketClosed: true });
  const token = await mkLink();
  const instance = (await post(app, token)).json().instance as string;

  await handleConnectionEvent(pool, openEvent(instance, '+5531999990000'));

  assert.equal((await getProvisionLink(pool, token))?.status, 'blocked');
  const { rows } = await pool.query(`SELECT id, evolution_instance, phone FROM whatsapp_numbers`);
  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].id), id);
  assert.equal(rows[0].evolution_instance, OLD);
  assert.equal(rows[0].phone, PHONE);
});

test('webhook: substituta conecta SEM telefone no payload → descartada, número intocado, link segue ativo', async () => {
  await mkNumber();
  const { app } = buildApp({ socketClosed: true });
  const token = await mkLink();
  const instance = (await post(app, token)).json().instance as string;

  await handleConnectionEvent(pool, openEvent(instance, null));

  const { rows } = await pool.query(`SELECT evolution_instance FROM whatsapp_numbers`);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].evolution_instance, OLD);
  assert.equal(await getProvisioning(pool, instance), null);
  assert.equal((await getProvisionLink(pool, token))?.status, 'active');
});

test('webhook: link no 10º clique (exhausted) e telefone certo → migra mesmo assim (o 10º QR vale)', async () => {
  const id = await mkNumber();
  const { app } = buildApp({ socketClosed: true });
  const token = await mkLink(WS, 1);
  const instance = (await post(app, token)).json().instance as string;
  assert.equal((await getProvisionLink(pool, token))?.status, 'exhausted');

  await handleConnectionEvent(pool, openEvent(instance, PHONE));

  const { rows } = await pool.query(`SELECT id, evolution_instance FROM whatsapp_numbers`);
  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].id), id);
  assert.equal(rows[0].evolution_instance, instance);
  assert.equal((await getProvisionLink(pool, token))?.status, 'consumed');
});

test('GET da substituta já open NÃO consome por polling (quem decide é o webhook)', async () => {
  await mkNumber();
  const { app } = buildApp({ socketClosed: true, newState: 'open' });
  const token = await mkLink();
  const instance = (await post(app, token)).json().instance as string;

  const res = await app.inject({ method: 'GET', url: `/admin/whatsapp/link/${token}/reconnect/${instance}`, headers: H });

  assert.equal(res.statusCode, 200);
  assert.equal(res.json().state, 'connecting');
  assert.equal((await getProvisionLink(pool, token))?.status, 'active');
});

// ── Prova de vida pelo que o worker recebeu ──────────────────────────────────

test('latestLiveInboundTs: só conta inbound live do número da instância', async () => {
  const id = await mkNumber();
  const ins = (direction: string, source: string, ago: string, ev: string) => pool.query(
    `INSERT INTO messages (whatsapp_number_id, workspace_id, agent, channel, identifier, author, direction, text, evolution_event_id, created_at, ingest_source)
     VALUES ($1, $2, 'ws', 'whatsapp', '5531977776666', 'lead', $3, 'oi', $4, NOW() - $5::interval, $6)`,
    [id, WS, direction, ev, ago, source],
  );
  assert.equal(await latestLiveInboundTs(pool, OLD), null);
  await ins('inbound', 'live', '3 hours', 'e1');
  await ins('outbound', 'live', '10 minutes', 'e2'); // envio não prova recepção
  await ins('inbound', 'backfill', '5 minutes', 'e3'); // histórico importado não é ao vivo
  const ts = await latestLiveInboundTs(pool, OLD);
  assert.ok(ts);
  const ageMin = (Date.now() - ts!.getTime()) / 60_000;
  assert.ok(ageMin > 170 && ageMin < 190, `esperava ~180 min, veio ${ageMin}`);
  assert.equal(await latestLiveInboundTs(pool, 'instancia-de-sistema'), null);
});
