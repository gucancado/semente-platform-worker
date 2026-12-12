import { extractProbeCode, ownCloudText } from '../whatsapp/own-cloud.js';

export type EvolutionDeps = { baseUrl: string; apiKey: string; fetch?: typeof fetch };

async function call(deps: EvolutionDeps, method: string, path: string, body?: unknown): Promise<any> {
  const f = deps.fetch ?? fetch;
  const res = await f(`${deps.baseUrl}${path}`, {
    method,
    headers: { 'apikey': deps.apiKey, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  } as any);
  if (!res.ok) throw new Error(`Evolution ${method} ${path} → ${res.status}`);
  return res.json();
}

const EVO_TIMEOUT_MS = 15_000;

async function evo(deps: EvolutionDeps, method: string, path: string, body?: unknown, opts?: { discardBody?: boolean }): Promise<any> {
  const f = deps.fetch ?? fetch;
  const res = await f(`${deps.baseUrl}${path}`, {
    method,
    headers: { apikey: deps.apiKey, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(EVO_TIMEOUT_MS),
  } as any);
  if (!res.ok) throw new Error(`Evolution ${method} ${path} → ${res.status}`);
  if (opts?.discardBody) return res.json().catch(() => ({}));
  return res.json();
}

// Eventos que o worker precisa por instância. CONNECTION_UPDATE/QRCODE p/ status,
// MESSAGES_UPSERT p/ ingestão. Sem isso o número novo não atualiza status nem recebe msgs.
const INSTANCE_WEBHOOK_EVENTS = ['MESSAGES_UPSERT', 'CONNECTION_UPDATE', 'QRCODE_UPDATED'];

export async function createEvolutionInstance(deps: EvolutionDeps, instance: string, webhook?: { url: string; secret: string }) {
  await call(deps, 'POST', '/instance/create', { instanceName: instance, qrcode: true, integration: 'WHATSAPP-BAILEYS' });
  // O webhook GLOBAL da Evolution NÃO envia X-Evolution-Secret → o /webhook do worker
  // rejeitaria (401). Por isso registramos um webhook POR-INSTÂNCIA com o secret + eventos.
  if (webhook) await setInstanceWebhook(deps, instance, webhook);
}

/**
 * Garante a instância de forma idempotente. Se o create falhar mas a instância
 * já existir (connectionState responde), segue. Sempre (re)registra o webhook
 * por-instância; se o webhook falhar após o create, faz rollback (delete).
 */
export async function ensureEvolutionInstance(deps: EvolutionDeps, instance: string, webhook: { url: string; secret: string }) {
  let created = false;
  try {
    await call(deps, 'POST', '/instance/create', { instanceName: instance, qrcode: true, integration: 'WHATSAPP-BAILEYS' });
    created = true;
  } catch (e) {
    // pode já existir — confirma via connectionState; se não existir mesmo, propaga.
    try { await getConnectionState(deps, instance); } catch { throw e; }
  }
  try {
    await setInstanceWebhook(deps, instance, webhook);
  } catch (e) {
    if (created) { try { await deleteInstance(deps, instance); } catch { /* idempotente */ } }
    throw e;
  }
}

export async function setInstanceWebhook(deps: EvolutionDeps, instance: string, p: { url: string; secret: string }) {
  await call(deps, 'POST', `/webhook/set/${instance}`, {
    webhook: {
      enabled: true,
      url: p.url,
      headers: { 'Content-Type': 'application/json', 'X-Evolution-Secret': p.secret },
      byEvents: false,
      base64: false,
      events: INSTANCE_WEBHOOK_EVENTS,
    },
  });
}
export async function getQrCode(deps: EvolutionDeps, instance: string): Promise<{ base64: string; pairingCode?: string }> {
  const r = await call(deps, 'GET', `/instance/connect/${instance}`);
  return { base64: r.base64 ?? r.qrcode?.base64 ?? '', pairingCode: r.pairingCode ?? r.code };
}
export async function getConnectionState(deps: EvolutionDeps, instance: string): Promise<'open'|'connecting'|'close'> {
  // `evo()` (com timeout de 15s), não `call()`: os dois vigias (sistema e sonda)
  // chamam isto a cada tick, e um socket pendurado deixaria o `loop()` deles
  // preso em `running=true` pra sempre — mesmo erro/formato de retorno de antes,
  // só com prazo (review round 1, item 6).
  const r = await evo(deps, 'GET', `/instance/connectionState/${instance}`);
  return (r.instance?.state ?? r.state ?? 'close') as 'open'|'connecting'|'close';
}
/**
 * Reafirma a presença do companion como `unavailable`.
 *
 * O Baileys só emite presença UMA vez, na transição pra `open`
 * (`sendPresenceUpdate(markOnlineOnConnect ? 'available' : 'unavailable')`), e o
 * estado DECAI no servidor do WhatsApp. Quando decai, o WhatsApp volta a tratar
 * o companion como ativo e SUPRIME o push no celular do cliente — quanto mais
 * estável a sessão, pior (sessão que reconecta se auto-cura no `open` novo).
 * Provado na Luhma (42d sem reconectar): sem push → este POST → push de volta.
 */
export async function setPresenceUnavailable(deps: EvolutionDeps, instance: string) {
  await call(deps, 'POST', `/instance/setPresence/${instance}`, { presence: 'unavailable' });
}
/**
 * `true` quando a Evolution reporta a instância como `open` mas o socket da
 * sessão está FECHADO: toda chamada que usa o socket responde 400
 * `Connection Closed`. Medido em 2026-12 na v2.3.7 (FXN e Bluma RH, 5 dias
 * assim): nesse estado NADA pela API reabre a sessão na mesma instância —
 * `/instance/restart` é no-op (fecha o que já fechou e, como o estado diz
 * `open`, não reconecta), e logout/delete falham porque tentam avisar o
 * WhatsApp pelo socket morto. Só uma instância nova (ou reiniciar o processo
 * da Evolution) recupera o número.
 *
 * Erro de rede/timeout = `false`: sem resposta não há prova de socket fechado.
 */
export async function isSessionSocketClosed(deps: EvolutionDeps, instance: string): Promise<boolean> {
  const f = deps.fetch ?? fetch;
  try {
    const res = await f(`${deps.baseUrl}/instance/setPresence/${instance}`, {
      method: 'POST',
      headers: { apikey: deps.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ presence: 'unavailable' }),
      signal: AbortSignal.timeout(EVO_TIMEOUT_MS),
    } as any);
    if (res.ok) return false;
    const body = await res.json().catch(() => null);
    return /Connection Closed/i.test(JSON.stringify(body ?? ''));
  } catch {
    return false;
  }
}
export async function logoutInstance(deps: EvolutionDeps, instance: string) { await call(deps, 'DELETE', `/instance/logout/${instance}`); }
export async function deleteInstance(deps: EvolutionDeps, instance: string) { await call(deps, 'DELETE', `/instance/delete/${instance}`); }
export async function sendText(deps: EvolutionDeps, instance: string, to: string, text: string): Promise<{ sendId: string }> {
  const r = await call(deps, 'POST', `/message/sendText/${instance}`, { number: to, text });
  return { sendId: r.key?.id ?? r.id ?? '' };
}

/**
 * Resolve o LID de privacidade do WhatsApp p/ o número real, quando disponível.
 * Mensagens @lid trazem o número em `*Alt` (remoteJidAlt/participantAlt). Sem alt,
 * mantém o jid original. Para @g.us e @s.whatsapp.net, retorna o próprio jid.
 */
export function canonicalJid(jid: string | null | undefined, jidAlt: string | null | undefined): string {
  if (jid && jid.endsWith('@lid') && jidAlt && jidAlt.endsWith('@s.whatsapp.net')) return jidAlt;
  return jid ?? '';
}

/** Normaliza jid de grupo da Evolution ('<id>@g.us') p/ o formato do identifier ('+<id>'). */
export function normalizeGroupJid(raw: string): string {
  const idPart = raw.split('@')[0] ?? '';
  return idPart.startsWith('+') ? idPart : `+${idPart}`;
}

/** Uma página de mensagens da instância (Evolution v2 paginado, desc por messageTimestamp). */
export async function fetchMessages(
  deps: EvolutionDeps,
  instance: string,
  page: number,
  offset = 100
): Promise<{ records: any[]; total: number; pages: number }> {
  // `evo()` (timeout 15s), mesma razão de `getConnectionState` acima: os dois
  // vigias leem o store a cada tick via `fetchLatestMessageTs` (que chama esta
  // função), e sem prazo um socket pendurado travaria o `loop()` para sempre.
  const r = await evo(deps, 'POST', `/chat/findMessages/${instance}`, { where: {}, page, offset });
  const m = r?.messages ?? {};
  return { records: Array.isArray(m.records) ? m.records : [], total: m.total ?? 0, pages: m.pages ?? 0 };
}

/** Registros lidos quando há filtro. O vigia pula no máximo 6 avisos por episódio. */
const SKIP_SCAN_PAGE = 20;
/** Sondas + avisos podem ocupar o topo do store INTEIRO de um número quieto. */
const SKIP_SCAN_MAX_PAGES = 5;

/**
 * Instante da mensagem mais recente no store da Evolution desta instância.
 *
 * É o sinal de vida que `connectionState` não dá: medido em 2026-09-12, uma
 * instância reportava `open` enquanto o store não recebia nada havia 4 dias.
 * `findMessages` pagina em ordem decrescente de `messageTimestamp`, então o
 * primeiro registro da primeira página é o mais novo.
 */
export async function fetchLatestMessageTs(
  deps: EvolutionDeps,
  instance: string,
  opts?: { skip?: (record: unknown) => boolean; maxPages?: number },
): Promise<Date | null> {
  // Sem filtro basta o registro do topo — uma chamada.
  if (!opts?.skip) {
    const { records } = await fetchMessages(deps, instance, 1, 1);
    return latestTrafficTs(records);
  }
  // Sondas, avisos e cópias do nosso número podem ocupar o topo do store
  // inteiro de um número quieto: pagina até achar tráfego real.
  const maxPages = opts.maxPages ?? SKIP_SCAN_MAX_PAGES;
  for (let page = 1; page <= maxPages; page++) {
    const { records } = await fetchMessages(deps, instance, page, SKIP_SCAN_PAGE);
    if (records.length === 0) return null;
    const ts = latestTrafficTs(records, opts.skip);
    if (ts) return ts;
  }
  return null;
}

/**
 * Instante do registro mais recente que NÃO é pulado. `records` vem em ordem
 * decrescente de `messageTimestamp` (é como `findMessages` pagina). Página
 * inteira pulada, store vazio ou timestamp ilegível = sem tráfego (null).
 */
export function latestTrafficTs(records: unknown[], skip?: (record: unknown) => boolean): Date | null {
  const top = skip ? records.find((r) => !skip(r)) : records[0];
  const raw = (top as { messageTimestamp?: unknown } | undefined)?.messageTimestamp;
  const secs = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isFinite(secs) && secs > 0 ? new Date(secs * 1000) : null;
}

/**
 * Baixa + descriptografa a mídia de uma mensagem sob demanda (webhook usa
 * base64:false → bytes não vêm no payload). `rawMessage` = objeto `data` do
 * webhook (tem `key`+`message`). Pode responder base64 vazio se a mídia ainda
 * não foi descriptografada — o caller (service) trata vazio como retryable.
 */
export async function getBase64FromMediaMessage(
  deps: EvolutionDeps, instance: string, rawMessage: unknown
): Promise<{ base64: string; mimetype: string | null }> {
  const r = await call(deps, 'POST', `/chat/getBase64FromMediaMessage/${instance}`, { message: rawMessage });
  return { base64: typeof r?.base64 === 'string' ? r.base64 : '', mimetype: r?.mimetype ?? null };
}

export type ParsedParticipant = {
  phone: string;
  isAdmin: boolean;
  isLid: boolean;
  /** Dígitos do LID de privacidade (sem '@lid'), ou `null` quando o `id` cru não era um LID. */
  lid: string | null;
  /** Nome de exibição (`name` no payload de /group/participants), ou `null` quando ausente. */
  pushName: string | null;
};

/**
 * Participantes crus da Evolution → `{ phone, isAdmin, isLid, lid, pushName }`.
 *
 * O telefone TEM que sair no mesmo formato do `author` das mensagens, que é
 * `normalizeGroupJid(canonicalJid(key.participant, key.participantAlt))`
 * (src/webhook/evolution.ts:63-65). Aplicar só `normalizeGroupJid` produziria
 * '+<lid>' onde a mensagem tem '+5531…': roster duplicado, join furado com
 * messages.author e um LID mandado ao resolvedor do Bloquim como se fosse
 * telefone.
 *
 * `isLid` = o payload não trouxe o alt e o id continua sendo LID. Não é erro (é
 * o que o WhatsApp entrega); só não é telefone, e quem consome trata assim.
 *
 * `lid` é extraído do `id` CRU, independente de `isLid`/da resolução via alt:
 * mesmo quando o telefone real É conhecido (ex.: `GET /group/participants`
 * medido em produção devolve `id` LID + `phoneNumber` real no MESMO objeto),
 * o LID daquela pessoa continua existindo e precisa ser persistido — é o único
 * jeito de resolver as menções `@<lid>` que aparecem no TEXTO das mensagens.
 *
 * `admin` vem como 'admin' | 'superadmin' | null.
 */
export function parseParticipants(raw: any): ParsedParticipant[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((p) => typeof p?.id === 'string')
    .map((p) => {
      // A Evolution não é consistente no nome do campo alternativo entre
      // endpoints; aceitamos os shapes conhecidos e caímos no id quando não vem.
      const canonical = canonicalJid(p.id, p.jidAlt ?? p.participantAlt ?? p.phoneNumber ?? null);
      const rawId = p.id as string;
      return {
        phone: normalizeGroupJid(canonical),
        isAdmin: p.admin === 'admin' || p.admin === 'superadmin',
        isLid: canonical.endsWith('@lid'),
        lid: rawId.endsWith('@lid') ? rawId.slice(0, -'@lid'.length) : null,
        pushName: typeof p.name === 'string' && p.name.length > 0 ? p.name : null,
      };
    });
}

/**
 * URL da foto de perfil (CDN do WhatsApp, EXPIRA). `null` = **sem foto pública**,
 * que é resultado legítimo e precisa ser distinguível de falha.
 *
 * NÃO usa o `call()` deste arquivo de propósito, por duas razões medidas:
 *  - `call()` lança `Error` genérico com o status só embutido na string, então
 *    404 (sem foto) e 500 (Evolution com problema) chegariam idênticos ao sweep —
 *    e "sem foto" cairia no contador de falhas até o participante ser expulso da
 *    fila sem nunca receber o carimbo de `avatar_fetched_at`;
 *  - `call()` não tem timeout (nenhum `AbortSignal`), e este é um sweep de dezenas
 *    de chamadas seriais: uma pendurada trava o ciclo inteiro.
 */
export async function fetchProfilePictureUrl(
  deps: EvolutionDeps, instance: string, number: string,
): Promise<string | null> {
  const f = deps.fetch ?? fetch;
  const res = await f(`${deps.baseUrl}/chat/fetchProfilePictureUrl/${instance}`, {
    method: 'POST',
    headers: { apikey: deps.apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ number }),
    signal: AbortSignal.timeout(15000),
  } as any);
  // 404/400 = não há foto pública para esse número. Não é erro.
  if (res.status === 404 || res.status === 400) return null;
  if (!res.ok) throw new Error(`Evolution fetchProfilePictureUrl → ${res.status}`);
  const r = await res.json().catch(() => null);
  const url = (r as any)?.profilePictureUrl ?? (r as any)?.profilePicUrl ?? null;
  return typeof url === 'string' && url.length > 0 ? url : null;
}

/**
 * Lista os grupos da instância. Shape do retorno da Evolution varia por versão —
 * cobrimos array direto e {groups:[...]}; cada item tem id ('<id>@g.us') + subject.
 *
 * NÃO usa o `call()` deste arquivo de propósito (mesma razão de
 * `fetchProfilePictureUrl` abaixo): `call()` não tem timeout, e
 * `?getParticipants=true` é a chamada mais pesada que fazemos à Evolution — o
 * `groupFetchAllParticipating` do Baileys sobre TODOS os grupos do número
 * (~140 em produção). Se pendurar, o guard `running` do cron de grupos
 * (`group-sync-cron.ts`) só reseta no `finally`, que nunca chega — o ciclo
 * morre até o próximo restart do processo. Timeout aqui, não no `call()`
 * genérico: `call()` é usado por todo o resto do worker, e mudar o timeout
 * default é risco fora do escopo desta feature.
 */
const FETCH_ALL_GROUPS_TIMEOUT_MS = 120_000;

export async function fetchAllGroups(
  deps: EvolutionDeps,
  instance: string,
  opts?: { participants?: boolean },
): Promise<Array<{ jid: string; subject: string | null; participants?: ParsedParticipant[] }>> {
  const want = opts?.participants === true;
  const f = deps.fetch ?? fetch;
  const res = await f(`${deps.baseUrl}/group/fetchAllGroups/${instance}?getParticipants=${want}`, {
    method: 'GET',
    headers: { apikey: deps.apiKey, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(FETCH_ALL_GROUPS_TIMEOUT_MS),
  } as any);
  if (!res.ok) throw new Error(`Evolution fetchAllGroups ${instance} → ${res.status}`);
  const r: any = await res.json();
  const arr: any[] = Array.isArray(r) ? r : Array.isArray(r?.groups) ? r.groups : [];
  return arr
    .filter((g) => typeof g?.id === 'string')
    .map((g) => ({
      jid: normalizeGroupJid(g.id),
      subject: g.subject ?? g.subjectName ?? null,
      ...(want ? { participants: parseParticipants(g.participants) } : {}),
    }));
}

/**
 * Link de convite do grupo (`GET /group/inviteCode/{instance}?groupJid=<id>@g.us`)
 * — é o único jeito de ABRIR um grupo específico no WhatsApp Web por URL
 * (`web.whatsapp.com/accept?code=<código>`; quem já é membro cai direto na
 * conversa). Exige que a instância seja admin do grupo.
 *
 * O WhatsApp limita a rajada (medido 2026-10-09: ~11 chamadas seguidas e a 12ª
 * volta `404 rate-overlimit`), então quem chama deve CACHEAR e nunca varrer a
 * frota com isto. Qualquer falha devolve null: o código é efêmero (o admin pode
 * revogar) e "não deu pra gerar" não é motivo pra derrubar quem chamou.
 *
 * `groupJid` no formato interno ('+<dígitos>', igual a `messages.identifier`).
 */
export async function fetchGroupInviteCode(
  deps: EvolutionDeps,
  instance: string,
  groupJid: string,
): Promise<string | null> {
  const f = deps.fetch ?? fetch;
  const digits = groupJid.replace(/^\+/, '');
  try {
    const res = await f(
      `${deps.baseUrl}/group/inviteCode/${instance}?groupJid=${digits}@g.us`,
      {
        method: 'GET',
        headers: { apikey: deps.apiKey, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(EVO_TIMEOUT_MS),
      } as any,
    );
    if (!res.ok) return null;
    const r: any = await res.json();
    const code = typeof r?.inviteCode === 'string' ? r.inviteCode.trim() : '';
    return /^[A-Za-z0-9]+$/.test(code) ? code : null;
  } catch {
    return null;
  }
}

/**
 * Roster de UM grupo via `GET /group/participants/{instance}?groupJid=<id>@g.us`
 * — usado pelo sync do escopo 'agent' (`agent-group-sync.ts`), que não tem
 * como pedir `fetchAllGroups?getParticipants=true` porque o grupo não é
 * VARRIDO por número (é uma linha legada sem `whatsapp_number_id`); a Evolution
 * só devolve LID+telefone+nome juntos nesse endpoint específico, medido em
 * produção como `{"participants":[{"id":"<lid>@lid","phoneNumber":"<jid>",
 * "admin":"admin"|"superadmin"|null,"name":string|null,"imgUrl":string}]}`.
 *
 * `groupJid` chega no formato interno ('+<dígitos>', igual a `messages.identifier`)
 * — removemos o '+' e acrescentamos '@g.us', que é o que a Evolution espera.
 *
 * NÃO usa o `call()` genérico deste arquivo, mesma razão de
 * `fetchProfilePictureUrl`/`fetchAllGroups` acima: `call()` não tem timeout, e
 * este helper roda em loop (um grupo por vez) dentro do sync do escopo agent —
 * uma chamada pendurada travaria o ciclo inteiro sem prazo.
 *
 * 404 = grupo não encontrado pela Evolution (saiu do grupo, jid errado, etc.) →
 * trata como "sem roster" (`[]`), não como falha — é resultado legítimo, não
 * motivo pra derrubar o sync do grupo.
 */
export async function fetchGroupParticipants(
  deps: EvolutionDeps,
  instance: string,
  groupJid: string,
): Promise<ParsedParticipant[]> {
  const digits = groupJid.startsWith('+') ? groupJid.slice(1) : groupJid;
  const f = deps.fetch ?? fetch;
  const res = await f(`${deps.baseUrl}/group/participants/${instance}?groupJid=${digits}@g.us`, {
    method: 'GET',
    headers: { apikey: deps.apiKey, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(30000),
  } as any);
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`Evolution fetchGroupParticipants ${instance} → ${res.status}`);
  const r: any = await res.json();
  return parseParticipants(r?.participants);
}

export type MessageKey = { id: string; remoteJid: string; fromMe: boolean };

export async function markMessageAsRead(deps: EvolutionDeps, instance: string, key: MessageKey): Promise<void> {
  await evo(deps, 'POST', `/chat/markMessageAsRead/${instance}`, { readMessages: [key] }, { discardBody: true });
}

export async function archiveChat(deps: EvolutionDeps, instance: string, key: MessageKey): Promise<void> {
  await evo(deps, 'POST', `/chat/archiveChat/${instance}`, { lastMessage: { key }, chat: key.remoteJid, archive: true }, { discardBody: true });
}

export async function fetchInstanceOwner(deps: EvolutionDeps, instance: string): Promise<string | null> {
  const r = await evo(deps, 'GET', `/instance/fetchInstances?instanceName=${encodeURIComponent(instance)}`);
  // O filtro `instanceName` da Evolution não é garantia: escolhe a linha DA instância
  // pedida. Sem ela, null — sondar o dono de outra instância seria pior que não sondar.
  const rows: any[] = Array.isArray(r) ? r : r ? [r] : [];
  const row = rows.find((x) => x && (x.name === instance || x.instance?.instanceName === instance || x.instanceName === instance));
  const jid = row?.ownerJid ?? row?.instance?.owner ?? null;
  if (typeof jid !== 'string') return null;
  const d = (jid.split('@')[0] ?? '').split(':')[0]?.replace(/\D+/g, '') ?? '';
  return d || null;
}

const PROBE_SCAN_PAGE = 50;
const PROBE_SCAN_MAX_PAGES = 5;

export async function findProbeInStore(deps: EvolutionDeps, instance: string, code: string, sinceSec: number): Promise<boolean> {
  for (let page = 1; page <= PROBE_SCAN_MAX_PAGES; page++) {
    const r = await evo(deps, 'POST', `/chat/findMessages/${instance}`, { where: {}, page, offset: PROBE_SCAN_PAGE });
    const records: any[] = Array.isArray(r?.messages?.records) ? r.messages.records : [];
    if (records.length === 0) return false;
    for (const rec of records) {
      // Check code match BEFORE the stop condition, so probe's own record isn't skipped by ts skew
      if (extractProbeCode(ownCloudText(rec?.message)) === code) return true;
      const ts = Number(rec?.messageTimestamp ?? 0);
      if (ts && ts < sinceSec) return false;
    }
    // Stop early if fewer than 50 records returned (incomplete page = end of store)
    if (records.length < PROBE_SCAN_PAGE) return false;
  }
  return false;
}
