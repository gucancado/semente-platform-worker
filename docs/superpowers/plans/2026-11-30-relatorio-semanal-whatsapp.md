# Relatório semanal por WhatsApp — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Toda segunda gerar, por cliente, o resumo semanal de métricas no formato do modelo e entregá-lo pelo número Cloud do Saturno aos destinatários escolhidos, depois que eles tocam em "Receber relatórios".

**Architecture:** O painel (BCD) guarda destinatários + config por cliente e expõe os números de mídia das duas semanas num endpoint interno (mesmas RPCs dos dashboards + 1 chamada de conferência na Graph). O `semente-platform-worker` gera o relatório (números → código; destaques/leitura/pergunta → 1 chamada Sonnet 5.5 em JSON), monta a mensagem, manda o template-convite e, no toque do botão, envia os textos livres.

**Tech Stack:** Worker: Node 24 + TS ESM, Fastify, pg, `node --test` + tsx, camada `src/llm/`. Painel: Next 15, supabase-js (`rpcAll`/`fetchAll`), checks `pnpm check:*`.

**Spec:** `docs/superpowers/specs/2026-11-30-relatorio-semanal-whatsapp-design.md` (neste repo).

## Global Constraints

- O Saturno envia SEMPRE pelo número Cloud (`cloudPhoneNumberIdForAgent(WHATSAPP_CLOUD_NUMBERS_JSON, config.CONNECTION_NOTIFY_CLOUD_AGENT)`), nunca pela Evolution.
- Todo número da mensagem sai do código; a IA só devolve texto (destaques, leitura, pergunta, pontos extras).
- Mensagem de cliente: SEM emoji, negrito com `*`, formato do Anexo do spec. Variação = (atual − anterior)/anterior × 100, 1 casa, vírgula decimal; base 0 → "novo".
- "Pontos para conferir" NUNCA entra na mensagem do cliente.
- Semana = segunda a domingo da última semana fechada (dia SP); comparação = os 7 dias anteriores.
- Modo nasce `off`. Com `WEEKLY_REPORT_TEST_TO` definido, todo envio vai só para esse número.
- Worker: imports com `.js`. Painel: imports relativos sem extensão. Commits com `git -c user.email=gustavo.azvd@gmail.com -c user.name="Gustavo Azevedo"`, `git add` só com caminhos explícitos (há trabalho de outra sessão não commitado no BCD).
- Migrations: worker `080_weekly_report.sql`; painel `0143_weekly_report.sql` (registrar em `_migrations` se aplicada fora do `pnpm migrate`).

## Review Focus

1. Destinatário com relatório de vários clientes toca o botão duas vezes → o 2º toque não reenvia (teste em Task W6).
2. Cliente sem Google/sem WhatsApp/sem Meta → a seção some, sem "R$ 0,00" (teste em Task W2).
3. Conversão com base anterior 0 ou investimento 0 → "novo"/custo "—", nunca `Infinity`/`NaN` (teste em Task W2).
4. IA devolve JSON inválido → status `failed`, nada é enviado, retenta em 1h (teste em Tasks W3 e W5).
5. Toque no botão de convite antigo depois da semana nova gerada → manda a semana mais recente pronta (teste em Task W6).

---

## Contrato entre os repos (fonte única; Tasks B2 e W5 implementam os dois lados)

`GET {PANEL_URL}/api/internal/weekly-report/{workspaceId}?since=YYYY-MM-DD&until=YYYY-MM-DD&prevSince=…&prevUntil=…`, header `X-Panel-Token` = `WORKER_PANEL_TOKEN`. 404 se o workspace não tem cliente; 503 `database_unavailable`.

```ts
type ConvCfg = { label: string; actionType: string; campaignNameContains?: string };
type ReportConfig = {
  contactName?: string;
  meta?: { conversions: ConvCfg[]; ecommerce?: boolean; showAddToCart?: boolean };
  google?: { conversions: ConvCfg[]; ecommerce?: boolean };
  sumSiteContactAndConversations?: boolean; // só NeuroImpulse
};
type ConvValue = { label: string; actionType: string; value: number; spendBasis: number };
type PlatformWeek = {
  spend: number; impressions: number; clicks: number;
  reach: number | null; linkClicks: number | null;
  conversions: ConvValue[];
  messagingConversations: number | null;   // Meta: onsite_conversion.messaging_conversation_started_7d
  addToCart: number | null; purchases: number | null; revenue: number | null;
};
type CampaignWeek = { name: string; spend: number; conversions: ConvValue[]; messagingConversations: number | null; revenue: number | null };
type PlatformReport = {
  current: PlatformWeek; previous: PlatformWeek;
  campaigns: CampaignWeek[];               // semana atual, top 6 por spend > 0
  graph: { spend: number; reach: number | null; prevSpend: number; prevReach: number | null } | null; // só meta
  graphError: string | null;
};
type WeeklyReportNumbers = {
  workspaceId: string; clientName: string; config: ReportConfig;
  recipients: { userId: string; name: string; phone: string }[];
  meta: PlatformReport | null; google: PlatformReport | null;   // null = cliente sem a plataforma ativa ou sem config
  balances: { platform: 'meta_ads' | 'google_ads'; display: string; runwayDays: number | null }[];
};
```

Também: `GET {PANEL_URL}/api/internal/weekly-report/recipients` → `{ workspaces: { workspaceId: string; recipients: {userId,name,phone}[] }[] }` (só workspaces com ≥1 destinatário ativo e config).

No worker: `GET /weekly-reports/:workspaceId/latest` (X-Panel-Token) → `{ weekStart, status, messageText, checks: string[], generatedAt } | 404`, usado pela pré-visualização do painel.

---

### Task B1: Painel — tabelas e seed da config

**Files:**
- Create: `beeads-central-de-dados/db/migrations/0143_weekly_report.sql`
- Create: `beeads-central-de-dados/db/seed/weekly_report_config.sql`

**Interfaces:**
- Produces: tabelas `weekly_report_recipients(user_id text pk, name text not null, phone text not null check (phone ~ '^\d{12,13}$'), active boolean default true, created_at, updated_at)`, `weekly_report_subscriptions(client_id uuid fk clients on delete cascade, user_id text, created_at, primary key(client_id,user_id))`, `weekly_report_config(client_id uuid pk fk, config jsonb not null, updated_at)`. RLS enable; `tenant_select` nas duas tenant-bound (modelo da 0031: `client_id in (select id from clients where bloquim_workspace_id = any(app_workspace_ids()))`); recipients sem policy (deny-all).

- [ ] **Step 1:** Escrever a migration (idempotente: `create table if not exists`, `drop policy if exists`).
- [ ] **Step 2:** Montar o seed: para cada cliente da tabela do Anexo do spec, ler o catálogo real (`select c.slug, m.platform, m.action_type, m.label from client_conversion_metrics m join clients c ...` + `client_platforms.goal_action_type`) e escrever o `config` com os `actionType` EXISTENTES no banco (Meta: nomes do painel, ex. `purchase`, `lead`, `offsite_conversion.fb_pixel_custom.BeeCttWpp`; Google: nome da conversion action). Conversas ficam fora de `conversions` (vêm de `messagingConversations`). `campaignNameContains` só onde o cliente tem campanhas por objetivo (Tag Less, Pousada, Ludi) — derivar de `select distinct name from meta_campaigns` do cliente. `on conflict (client_id) do update`.
- [ ] **Step 3:** Aplicar no banco (`cd worker; pnpm tsx src/cli/apply-migration.ts ../db/migrations/0143_weekly_report.sql`, depois o seed pelo mesmo CLI) e conferir `select count(*) from weekly_report_config` = 11.
- [ ] **Step 4:** Commit (`db/migrations/0143_weekly_report.sql db/seed/weekly_report_config.sql`).

### Task B2: Painel — endpoint interno de números

**Files:**
- Create: `web/src/lib/weekly-report-numbers.ts` (puro), `web/src/lib/weekly-report-numbers.check.ts`
- Create: `web/src/lib/weekly-report-graph.ts` (chamada Graph), `web/src/app/api/internal/weekly-report/[workspaceId]/route.ts`, `web/src/app/api/internal/weekly-report/recipients/route.ts`
- Modify: `web/package.json` (script `check:weekly-report-numbers`)

**Interfaces:**
- Consumes: `listLevelChildrenMeta(clientId,'campaign',null,since,until,goalActionType,actionTypes)`, `listLevelChildrenGoogle(clientId,'campaign',null,since,until,nameContains,purchaseTypes,actionTypes)`, `getPlatformBalances`, `computeRunwayDays`, `balanceChipText`, `isValidPanelToken`.
- Produces: `buildPlatformWeek(rows: EntityRow[], cfg: {conversions: ConvCfg[]}, platform: 'meta_ads'|'google_ads'): PlatformWeek`, `buildCampaigns(rows, cfg, max=6): CampaignWeek[]`, tipos do Contrato exportados de `weekly-report-numbers.ts`.

- [ ] **Step 1: check falhando** — `weekly-report-numbers.check.ts` com asserts:
  - 2 campanhas (spend 100 e 50, `conversions:{lead:4, purchase:1}`) e cfg `[{label:'Cadastros',actionType:'lead'}]` → `spend=150`, `conversions[0]={label:'Cadastros',actionType:'lead',value:4,spendBasis:150}`.
  - cfg com `campaignNameContains:'[LEAD]'` e só a campanha "X [LEAD]" com spend 100 → `spendBasis=100` (casamento sem caixa).
  - `conversions` null (Google fora de campaign) → `value 0`, nunca NaN.
  - `messagingConversations` soma `conversions['onsite_conversion.messaging_conversation_started_7d']` (pedir esse action type à RPC junto com os do cfg), `null` no Google.
  - `reach` do PlatformWeek = `null` (reach não soma; vem da Graph).
- [ ] **Step 2:** `pnpm check:weekly-report-numbers` → FAIL (módulo inexistente).
- [ ] **Step 3:** Implementar `weekly-report-numbers.ts`. Receita = Σ`purchaseValue`; compras = Σ`purchases`; addToCart = Σ`conversions['add_to_cart']` (pedir o type) só se `showAddToCart`.
- [ ] **Step 4:** check PASS.
- [ ] **Step 5:** `weekly-report-graph.ts`: `fetchMetaAccountWeek(accountId: string, token: string, ranges: [{since,until},{since,until}], nameContains: string|null): Promise<{spend,reach,prevSpend,prevReach}>` — `GET act_<id>/insights?fields=spend,reach&time_ranges=[…]` (nível account) ou, com `nameContains`, `level=campaign&filtering=[{field:"campaign.name",operator:"CONTAIN",value}]` somando spend e reach=null. `AbortSignal.timeout(30_000)`. Token: `resolveMetaToken` equivalente do web (conexão própria → decifra com `PLATFORM_TOKEN_KEY` via o `token-crypto` do web; senão `META_SYSTEM_USER_TOKEN`); conexão `broken`/`disconnected` → lança `Error('connection_broken')`.
- [ ] **Step 6:** Rotas. `[workspaceId]`: auth `isValidPanelToken`, valida datas `^\d{4}-\d{2}-\d{2}$`, resolve cliente por `bloquim_workspace_id`, lê config/recipients, monta `WeeklyReportNumbers` (Graph em try/catch → `graphError`), `export const dynamic = "force-dynamic"`. `recipients`: join subscriptions × recipients ativos × config.
- [ ] **Step 7:** `npx tsc --noEmit` e `pnpm build` no web; curl local com token: `curl -H "X-Panel-Token: $T" localhost:3001/api/internal/weekly-report/<ws-art-blue>?since=2026-11-23&until=2026-11-29&prevSince=2026-11-16&prevUntil=2026-11-22` → JSON com `meta.current.spend > 0`; sem token → 401.
- [ ] **Step 8:** Commit dos arquivos acima.

### Task B3: Painel — tela "Relatório semanal"

**Files:**
- Create: `web/src/app/[slug]/relatorio-semanal/page.tsx`, `web/src/app/[slug]/relatorio-semanal/actions.ts`, `web/src/components/weekly-report/RecipientsForm.tsx`, `web/src/lib/phone-e164.ts` + `.check.ts`
- Modify: `web/src/lib/worker-client.ts` (`getLatestWeeklyReport(workspaceId)`), menu: entrada no `HeaderQuickActions` (ícone `FileText`, só admin) — mesmo padrão do chip de Tags; `web/package.json`.

**Interfaces:**
- Consumes: `workspaceMembers`, `resolveIsAdmin`, `loadPageContextNoPeriod`, `GET /weekly-reports/:ws/latest` (Task W5).
- Produces: `normalizePhoneBR(input: string): string | null` (aceita `(31) 99999-9999`, `+55 31 …`, `5531…`; devolve 12–13 dígitos com `55`, ou null).

- [ ] **Step 1:** check `phone-e164` falhando: `normalizePhoneBR('(31) 99603-9118')==='5531996039118'`, `'+55 31 9603-9118'==='553196039118'`, `'123'===null`.
- [ ] **Step 2:** implementar; check PASS.
- [ ] **Step 3:** Página (admin; não-admin e público → `notFound()`): `PageHeading section="Relatório semanal"`, lista de membros do workspace (nome + caixa "recebe" + campo telefone preenchido do `weekly_report_recipients`), botão salvar por linha; abaixo, pré-visualização do último relatório (`<pre class="whitespace-pre-wrap">` da `messageText` e a lista `checks`), ou "ainda não gerado". Server actions re-checam admin e que o `userId` é membro do workspace; telefone inválido → erro inline.
- [ ] **Step 4:** `tsc` + `pnpm build`; abrir `/teste-whatsapp/relatorio-semanal` em dev, salvar um membro, conferir linhas no banco.
- [ ] **Step 5:** Commit.

### Task W1: Worker — template-convite

**Files:**
- Modify: `src/webhook-cloud/templates.ts` (constante `WEEKLY_REPORT_INVITE_TEMPLATE`), `src/cli/cloud-template.ts` (flag `--template=weekly_report`), `tests/webhook-cloud/templates.test.ts`

**Interfaces:**
- Produces: `WEEKLY_REPORT_INVITE_TEMPLATE_NAME = 'relatorios_semanais_v1'`, `WEEKLY_REPORT_INVITE_TEMPLATE` (UTILITY, pt_BR), `WEEKLY_REPORT_BUTTON_PAYLOAD_PREFIX = 'weekly_report:'`, `weeklyInviteParams(period: string): { bodyParams: string[] }`.

Corpo aprovado (fixo): `"Os relatórios semanais dos clientes ({{1}}) estão prontos.\n\nPosso te mandar agora?\n\nMensagem automática da BeeAds."` + componente `BUTTONS` com `{type:'QUICK_REPLY', text:'Receber relatórios'}`; exemplo `['23/11 a 29/11']`.

- [ ] **Step 1:** teste: `weeklyInviteParams('23/11 a 29/11').bodyParams` = `['23/11 a 29/11']`; o template tem 1 botão QUICK_REPLY com texto `'Receber relatórios'`; o corpo não termina em variável.
- [ ] **Step 2:** FAIL → implementar → PASS (`pnpm test`).
- [ ] **Step 3:** `buildCloudTemplatePayload` ganha `quickReplyPayload?: string` em `CloudTemplateMessage` → componente `{type:'button',sub_type:'quick_reply',index:'0',parameters:[{type:'payload',payload}]}`; teste do payload em `tests/webhook-cloud/send.test.ts`.
- [ ] **Step 4:** Commit. **Depois do commit, o controlador submete o template à Meta** (script com o token do Coolify, sem imprimir o token) para o relógio de aprovação começar.

### Task W2: Worker — montagem da mensagem e pontos para conferir (puro)

**Files:**
- Create: `src/weekly-report/core.ts`, `tests/weekly-report/core.test.ts`

**Interfaces:**
- Consumes: tipos do Contrato (copiar para `src/weekly-report/types.ts`, com comentário apontando para `web/src/lib/weekly-report-numbers.ts`).
- Produces:
  - `reportWeek(now: Date): { weekStart: string; since: string; until: string; prevSince: string; prevUntil: string; label: string }` — semana fechada em SP; `label` = `'23/11 a 29/11'`.
  - `fmtPct(cur: number, prev: number): string` → `'+12,5%'`, `'-3,0%'`, `'novo'` (prev 0, cur>0), `'0,0%'` (ambos 0).
  - `fmtBRL(n)` → `'R$ 1.234,56'`; `fmtInt(n)` → `'12.345'`.
  - `computeChecks(n: WeeklyReportNumbers, wa: WhatsappWeek | null): string[]`.
  - `buildClientMessage(n: WeeklyReportNumbers, wa: WhatsappWeek | null, ai: AiText, week: ReturnType<typeof reportWeek>): string`.
  - `type WhatsappWeek = { connected: boolean; numbers: {label:string; connected:boolean}[]; current: {newConversations:number; leads:number; qualified:number; won:number}; previous: {newConversations:number}; topTags: string[] }`
  - `type AiText = { destaquesMeta: string[]; destaquesGoogle: string[]; leitura: string; pergunta: string; pontosExtras: string[] }`

- [ ] **Step 1:** testes (valores exatos):
  - `reportWeek(new Date('2026-11-30T11:00:00Z'))` → `since '2026-11-23'`, `until '2026-11-29'`, `prevSince '2026-11-16'`, `prevUntil '2026-11-22'`, `label '23/11 a 29/11'`; `reportWeek(new Date('2026-11-30T02:00:00Z'))` (domingo 23h SP) → `since '2026-11-16'`.
  - `fmtPct(110,100)='+10,0%'`, `fmtPct(0,0)='0,0%'`, `fmtPct(5,0)='novo'`.
  - mensagem com `google: null` e `wa: null` não contém `'*Google Ads*'` nem `'*WhatsApp*'`; começa com `'Oi, Ana! Resumo da semana (23/11 a 29/11)'` quando `contactName:'Ana'`, `'Oi, pessoal!'` sem.
  - conversão com `value 0` → linha `Cadastros: 0 (…), custo por cadastro: —`.
  - mensagem não contém emoji (regex `\p{Extended_Pictographic}`) e não contém nenhum item de `computeChecks`.
  - `computeChecks`: `balances[{runwayDays:3}]` → contém "saldo"; `graph.spend` 10% acima do banco → contém "diverge"; conversão principal 0 com spend>0 → contém "zerada"; `wa.connected=false` → contém "desconectado"; evento ×3 com spend ±10% → contém "atípico".
  - Resumo geral soma investimento Meta+Google; não soma conversões de tipos diferentes, exceto `sumSiteContactAndConversations` (soma conv[0] + messagingConversations).
- [ ] **Step 2:** FAIL → implementar seguindo o formato do Anexo do spec linha a linha (Google: conversões `Math.round` e a linha "O Google registra vendas com atraso, os números da semana ainda podem subir." quando há conversão Google; e-commerce: `Receita R$ X (+Y%) | ROAS 3,2x (antes 2,8x)`). → PASS.
- [ ] **Step 3:** Commit.

### Task W3: Worker — texto da IA

**Files:**
- Create: `src/weekly-report/prompt.ts`, `tests/weekly-report/prompt.test.ts`
- Modify: `src/llm/tasks.ts` (`buildWeeklyReportLlm()` no molde de `buildWeeklyContextLlm`), `src/config.ts` (`WEEKLY_REPORT_MODE: z.enum(['off','dry-run','auto']).default('off')`, `WEEKLY_REPORT_PROVIDER` default `'anthropic'`, `WEEKLY_REPORT_MODEL` default `'claude-sonnet-5-5'`, `WEEKLY_REPORT_EFFORT` default `'medium'`, `WEEKLY_REPORT_TEST_TO: z.string().regex(/^\d{12,13}$/).optional()`)

**Interfaces:**
- Produces: `buildWeeklyReportPrompt(n, wa, meetings: {title:string; summary:string|null}[], weekContext: string|null): {system: string; user: string}`; `parseAiText(raw: string): AiText | null`.

- [ ] **Step 1:** testes: `parseAiText` aceita o JSON puro e o JSON dentro de ```json; recusa (→ null) faltando `leitura`, `destaquesMeta` não-array, `leitura` com emoji; corta `destaquesMeta` em 4. O `user` do prompt contém os números da semana já formatados e o resumo da semana (`weekly_context_summaries` da mesma semana, se houver).
- [ ] **Step 2:** FAIL → implementar. O `system` em português: papel do modelo (analista BeeAds), regras do Anexo que cabem à IA (leitura = o que mudou, causa provável, próximo passo; pergunta ao cliente; sem emoji; não inventar número — só citar números presentes no `user`; destaques = campanha, resultado e custo copiados dos números dados; `pontosExtras` = suspeitas internas, ex. disparo ativo contado como contato). Saída: SÓ o JSON `AiText`. → PASS.
- [ ] **Step 3:** Commit.

### Task W4: Worker — migration e acesso a dados

**Files:**
- Create: `migrations/080_weekly_report.sql`, `src/weekly-report/db.ts`, `tests/weekly-report/db.test.ts` (padrão `*.db.test.ts` dos testes de banco existentes, se houver helper; senão só tipagem)

**Interfaces:**
- Produces:
  - tabela `weekly_reports(workspace_id text, week_start date, status text check in ('ok','failed'), client_name text, message_text text, checks jsonb not null default '[]', sources jsonb, provider text, model text, tokens_in int, tokens_out int, cost_usd numeric, error text, generated_at timestamptz default now(), primary key(workspace_id, week_start))`.
  - tabela `weekly_report_deliveries(phone text, week_start date, invite_wamid text, invite_sent_at timestamptz, invite_error text, clicked_at timestamptz, sent_at timestamptz, sent_count int, error text, primary key(phone, week_start))`.
  - `upsertWeeklyReport(pool, row)`, `listReportsForWeek(pool, weekStart, workspaceIds: string[])`, `latestReport(pool, workspaceId)`, `latestReadyWeek(pool): string | null`, `claimDelivery(pool, phone, weekStart): Promise<boolean>` (`UPDATE ... SET clicked_at=now() WHERE phone=$1 AND week_start=$2 AND clicked_at IS NULL RETURNING 1` — o claim é a idempotência), `recordInvite(pool, phone, weekStart, wamid|null, error|null)`, `recordSent(pool, phone, weekStart, count, error|null)`, `pendingInvites(pool, weekStart): string[]`.
- [ ] **Step 1:** migration + funções; `pnpm build`.
- [ ] **Step 2:** aplicar em prod depois do merge (Task F1), não agora.
- [ ] **Step 3:** Commit.

### Task W5: Worker — geração (serviço, poller, CLI, rota de leitura)

**Files:**
- Create: `src/weekly-report/panel-client.ts`, `src/weekly-report/whatsapp-week.ts`, `src/weekly-report/service.ts`, `src/weekly-report/poller.ts`, `src/weekly-report/routes.ts`, `src/cli/weekly-report.ts`, `tests/weekly-report/service.test.ts`
- Modify: `src/index.ts` (registrar rotas + poller), `package.json` (script `weekly-report`)

**Interfaces:**
- Consumes: Contrato; `getStats(pool,{workspaceId, since, until, periodBasis:'arrival', kind:'dm'})`; status dos números (`whatsapp_numbers` do workspace, `status`/`removed_at`); digests (`episodes` do workspace na semana, mesma query de `weekly-context/db.ts` `wc:meetings`); `weekly_context_summaries` da semana; `llmCost`, `insertLlmMetric` (agent `'weekly-report'`, task `'weekly_report'`).
- Produces: `fetchReportNumbers(workspaceId, week): Promise<WeeklyReportNumbers>`, `fetchRecipients(): Promise<{workspaceId; recipients}[]>`, `generateWeeklyReport(deps, workspaceId, week): Promise<{status; messageText; checks; costUsd}>`, `runWeeklyReportTick(deps)`.

- [ ] **Step 1:** teste do serviço com `fetchNumbers`/`llm` falsos: `llm` devolvendo texto inválido → status `failed`, `messageText` null; válido → `ok`, mensagem contém `'*Meta Ads*'`, `checks` inclui os de `computeChecks` + `pontosExtras`.
- [ ] **Step 2:** FAIL → implementar. Poller: tick 15 min; a partir de segunda 08:00 SP gera, serial, os workspaces de `fetchRecipients()` sem linha `ok` na semana (falha regenera após 1h, máx. 3 tentativas pela contagem em `llm_metrics`? não — por `generated_at` + `error`, igual ao weekly-context). Modo `off` não inicia; `dry-run` gera mas não convida.
- [ ] **Step 3:** CLI `node dist/cli/weekly-report.js --workspace=<id>|--all [--week=YYYY-MM-DD] [--dry-run]` — gera, imprime mensagem + checks + custo; `--dry-run` não grava.
- [ ] **Step 4:** rota `GET /weekly-reports/:workspaceId/latest` (X-Panel-Token, `timingSafeEqual` como em ops-notify).
- [ ] **Step 5:** PASS + `pnpm build`. Commit.

### Task W6: Worker — convite e entrega no toque

**Files:**
- Create: `src/weekly-report/delivery.ts`, `tests/weekly-report/delivery.test.ts`
- Modify: `src/webhook-cloud/parser.ts` (`button: { text?, payload? }`; `ParsedCloudMessage.buttonPayload: string | null`), `src/webhook-cloud/routes.ts` (interceptar antes do bloco de comando `!`), `src/weekly-report/poller.ts`, `src/whatsapp/own-cloud.ts` (id do template, quando aprovado)

**Interfaces:**
- Consumes: W1 (`sendCloudTemplate` com `quickReplyPayload`), W4, `sendCloudText`.
- Produces: `planInvites(recipients, reportsByWs, now): { phone: string; workspaceIds: string[] }[]` (puro: convida quando todos os workspaces do destinatário têm `ok`, ou quando são ≥ 10:00 SP de segunda e há ≥1 `ok`); `handleWeeklyReportButton(deps, phone, payload): Promise<'sent'|'duplicate'|'nothing'>`; `buildRecipientMessages(reports, missingNames): string[]` (1ª = "Antes de enviar: pontos para conferir" com `*Cliente*` + itens, só se houver item ou relatório faltando; depois uma por cliente, ordem alfabética de `client_name`).

- [ ] **Step 1:** testes:
  - `planInvites`: 2 workspaces, 1 `ok` às 09:00 → nenhum convite; o mesmo às 10:00 → convite; ambos `ok` às 08:20 → convite.
  - `handleWeeklyReportButton` com `claimDelivery` false → `'duplicate'` e zero envios.
  - payload `weekly_report:2026-11-16` quando a semana pronta mais recente é `2026-11-23` → envia a `2026-11-23`.
  - `buildRecipientMessages`: sem checks e sem faltantes → só as mensagens de cliente.
  - com `WEEKLY_REPORT_TEST_TO`, `planInvites` troca todo telefone pelo de teste e junta os workspaces.
- [ ] **Step 2:** FAIL → implementar. Envio dos textos: serial, 1 s entre mensagens (ordem de chegada), `recordSent` com a contagem; falha de um envio não interrompe os outros, entra em `error`. O webhook faz `claimDelivery` inline, agenda o envio com `setImmediate` e responde 200 na hora (a Meta reenvia o evento se a resposta demorar). Não entra em inbox/trigger. CLI W5 ganha `--send-invite --to=<fone>`: manda o convite da semana a esse número já, sem esperar o poller.
- [ ] **Step 3:** PASS + `pnpm build`. Commit.

### Task F1: Deploy, dry-run e teste real

- [ ] **Step 1:** Painel: push no `master` (só os arquivos deste plano), esperar `running:healthy`.
- [ ] **Step 2:** Worker: aplicar `080` no banco do worker; envs no Coolify (prod e preview): `WEEKLY_REPORT_MODE=dry-run`, `WEEKLY_REPORT_TEST_TO=553196039118`; `PANEL_URL` já existe; `COOLIFY_TOKEN=… pnpm deploy`.
- [ ] **Step 3:** No container: `node dist/cli/weekly-report.js --all --dry-run` → mostrar ao Gustavo as 11 mensagens, os pontos e o custo real por cliente.
- [ ] **Step 4:** Template `APPROVED` (`cloud-template --template=weekly_report status`) → id em `OWN_TEMPLATE_IDS`, deploy.
- [ ] **Step 5:** Cadastrar Gustavo (553196039118) como destinatário de 2 clientes no painel; `node dist/cli/weekly-report.js --all` + `--send-invite --to=553196039118`. Gustavo toca no botão. Conferir: `weekly_report_deliveries` com `clicked_at`/`sent_at`, status `delivered` dos wamids e a chegada na instância `ws-a6908c04-24bd8aa8` (`POST /chat/findMessages`).
- [ ] **Step 6:** Relatar custo medido (IA de `llm_metrics agent='weekly-report'`; WhatsApp: 1 template utility por destinatário). Ligar `auto` e cadastrar Lucas e Angelo só com o ok do Gustavo.
