import Fastify from 'fastify';
import { config, assertTranscribeConfig, assertMeetingsCollectConfig, assertMeetingsReadConfig, assertMeetingSummaryConfig, assertWhatsappMediaConfig } from './config.js';
import { registerAdminRoutes } from './admin/routes.js';
import { registerContactsRoutes } from './contacts/routes.js';
import { registerWebhookRoutes } from './webhook/routes.js';
import { registerMcpRoutes } from './mcp/server.js';
import { registerDebugRoutes } from './debug/routes.js';
import { registerSdrRoutes } from './sdr/routes.js';
import { registerTimelineRoutes } from './timeline/routes.js';
import { registerProjectsRoutes } from './projects/routes.js';
import { registerWebhookCloudRoutes, registerSendCloudRoute } from './webhook-cloud/routes.js';
import { registerOpsNotifyRoute } from './ops-notify/routes.js';
import { cloudPhoneNumberIdForAgent, sendCloudTemplate, sendCloudText } from './webhook-cloud/send.js';
import { registerEpisodesRoutes } from './episodes/routes.js';
import { registerMemoriaRoutes } from './lua/routes.js';
import { registerProvisionRoutes } from './whatsapp/provision-routes.js';
import { registerReadRoutes } from './whatsapp/read-routes.js';
import { registerGroupReadRoutes } from './whatsapp/group-read-routes.js';
import { fetchGroupInviteCode } from './evolution/client.js';
import { registerBoardRoutes } from './whatsapp/board-routes.js';
import { registerWriteRoutes } from './whatsapp/write-routes.js';
import { registerOpportunityRoutes } from './whatsapp/opportunity-routes.js';
import { registerTagRoutes } from './whatsapp/tag-routes.js';
import { registerLossReasonRoutes } from './whatsapp/loss-reason-routes.js';
import { registerSettingsRoutes } from './whatsapp/settings-routes.js';
import { registerSuggestionRoutes } from './whatsapp/suggestion-routes.js';
import { registerMeetingsCollectRoutes } from './meetings-collect/routes.js';
import { registerMeetingsReadRoutes } from './meetings-read/routes.js';
import { registerAttributionRoutes } from './episodes/attribution-routes.js';
import { startMeetingsCollectPoller } from './meetings-collect/poller.js';
import { buildMeetingsCollectDeps } from './meetings-collect/runtime.js';
import { pool } from './db.js';
import { requireAgentToken } from './auth.js';
import { startTriggerPoller } from './triggers/poller.js';
import { startHoldsCleanupCron } from './goals/scheduling/holds-cleanup.js';
import { startReconcileCron } from './goals/scheduling/reconcile-trigger.js';
import { startOutboxDispatcher } from './events/dispatcher.js';
import { startLuaScheduler } from './lua/scheduler.js';
import { startFirefliesImportCron } from './integrations/fireflies/import-cron.js';
import { startProvisioningReaperCron } from './whatsapp/provisioning-reaper.js';
import { startGroupSyncCron } from './whatsapp/group-sync-cron.js';
import { startConnectionAlertSweep } from './whatsapp/connection-alerts.js';
import { startDownNotify } from './whatsapp/down-notify-start.js';
import { enqueueOps } from './ops-notify/queue.js';
import { startOpsFlusherFromConfig } from './ops-notify/start.js';
import { handleProbeReceipt } from './whatsapp/connection-probe-service.js';
import { setOwnCloudProbeHandler } from './webhook/routes.js';
import { startPresenceKeepalive } from './whatsapp/presence-keepalive.js';
import { startTranscriptionPoller } from './transcription/poller.js';
import { startSummaryPoller } from './meetings-summary/poller.js';
import { registerWeeklyContextRoutes } from './weekly-context/routes.js';
import { startWeeklyContextPoller } from './weekly-context/poller.js';
import { registerWeeklyReportRoutes } from './weekly-report/routes.js';
import { startWeeklyReportPoller } from './weekly-report/poller.js';
import { defaultWeeklyReportDeps } from './weekly-report/service.js';
import { startMeetingsAudioPoller } from './meetings-audio/poller.js';
import { startMeetingsRecoverPoller } from './meetings-recover/poller.js';
import { registerBotSessionDeadRoute, registerSpeakerActivityRoute } from './meetings-recover/routes.js';
import { startOpenAIHealth } from './openai-health/start.js';
import { r2Configured } from './integrations/r2.js';
import { startCreationPoller } from './whatsapp/opportunity-pipeline.js';
import { startAutoLossPoller } from './whatsapp/auto-loss.js';
import { startTagVocabularySync } from './whatsapp/tag-vocabulary-sync.js';
import { startJudgmentRunner } from './whatsapp/ai-judgment-runner.js';
import { startPatternPoller } from './whatsapp/ai-pattern-runner.js';
import { buildJudgmentLlm, buildPatternLlm, buildSummaryLlm, buildWeeklyContextLlm, buildWeeklyReportLlm } from './llm/tasks.js';
import { startWhatsappMediaPoller, startMediaRetentionPoller } from './whatsapp/media-poller.js';
import { retentionEnabled } from './whatsapp/media-policy.js';

async function main() {
  const app = Fastify({
    logger: { level: config.LOG_LEVEL },
    bodyLimit: 5 * 1024 * 1024, // 5MB — Evolution webhooks podem ser grandes com metadados
  });

  // Pra validar HMAC do Cloud webhook, precisamos do body bruto.
  // Fastify v5 registra um parser default pra application/json — precisamos
  // remover ANTES de adicionar o nosso (senão o default ganha precedência).
  app.removeContentTypeParser(['application/json']);

  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, function (req, body: Buffer, done) {
    // Atribuição em req e em req.raw (alguns paths checam um ou outro)
    (req as any).rawBody = body;
    if ((req as any).raw) (req as any).raw.rawBody = body;
    req.log.info(
      { len: body.length, url: req.url, contentType: req.headers['content-type'] },
      'content-type-parser: JSON received, rawBody set'
    );
    try {
      const parsed = body.length ? JSON.parse(body.toString('utf8')) : {};
      done(null, parsed);
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  // Health: público, sem auth
  app.get('/health', async () => ({ status: 'ok', ts: new Date().toISOString() }));

  // Webhook (Evolution): auth por shared secret no handler
  await app.register(registerWebhookRoutes);

  // Webhook Cloud (Meta WhatsApp Business Platform): GET verify + POST HMAC.
  // Público (sem X-Agent-Token), validado por HMAC dentro do handler.
  await app.register(registerWebhookCloudRoutes);

  // POST /send-cloud — chamado pelo orquestrador pra enviar via Cloud API.
  // Auth: X-Agent-Token (qualquer agente reconhecido pode usar).
  await app.register(async (scope) => {
    scope.addHook('preHandler', requireAgentToken);
    await registerSendCloudRoute(scope);
  });

  // POST /ops-notify — aviso de operação do painel central, enviado pelo número
  // Cloud (o MESMO remetente do aviso de queda). Auth própria no handler
  // (X-Ops-Notify-Token). Registrada SEMPRE: sem config ela responde 503
  // declarado, que é diagnosticável — rota ausente daria 404 e pareceria bug de
  // URL no painel. O destino e o remetente moram aqui, nunca no corpo do POST.
  await app.register(async (scope) => {
    registerOpsNotifyRoute(scope, {
      token: config.OPS_NOTIFY_TOKEN,
      to: config.OPS_NOTIFY_TO,
      phoneNumberId: cloudPhoneNumberIdForAgent(
        config.WHATSAPP_CLOUD_NUMBERS_JSON as Record<string, { agent: string; project: string }>,
        config.CONNECTION_NOTIFY_CLOUD_AGENT,
      ),
      cloudConfigured: Boolean(config.WHATSAPP_CLOUD_ACCESS_TOKEN),
      enqueue: (n) => enqueueOps(pool, { ...n, source: 'painel' }),
    });
  });

  // REST /contacts: auth por X-Agent-Token (registrado dentro do plugin)
  await app.register(async (scope) => {
    await registerContactsRoutes(scope);
  });

  // MCP /mcp: auth por X-Agent-Token (registrado dentro do plugin)
  await app.register(async (scope) => {
    await registerMcpRoutes(scope);
  });

  // Debug logs: agente posta texto livre, owner lê. Auth por X-Agent-Token.
  await app.register(async (scope) => {
    await registerDebugRoutes(scope);
  });

  // SDR: lead-state, handoff, meetings simulados. Auth por X-Agent-Token.
  await app.register(async (scope) => {
    await registerSdrRoutes(scope);
  });

  // Timeline (Fase 1 plano de ação): messages + llm_metrics. Auth por X-Agent-Token.
  await app.register(async (scope) => {
    await registerTimelineRoutes(scope);
  });

  // Config por (agent, project) — quiet_hours etc. Auth por X-Agent-Token.
  await app.register(async (scope) => {
    await registerProjectsRoutes(scope);
  });

  // Episódios (transcrições): leitura por X-Agent-Token + admin por X-Owner-Token.
  await app.register(async (scope) => {
    await registerEpisodesRoutes(scope);
  });

  // Memória da Lua (busca híbrida): leitura por X-Agent-Token.
  await app.register(async (scope) => {
    await registerMemoriaRoutes(scope);
  });

  // Admin endpoints: CRUD de projects/goals/agendas. Auth: X-Owner-Token (env OWNER_ADMIN_TOKEN).
  // Consumido pela GUI agentes.beeads.com.br.
  await app.register(async (scope) => {
    await registerAdminRoutes(scope);
  });

  // Provisionamento WhatsApp (painel central): auth X-Panel-Token.
  await app.register(async (scope) => {
    registerProvisionRoutes(scope, {
      pool,
      evolution: { baseUrl: config.EVOLUTION_API_URL, apiKey: config.EVOLUTION_API_KEY },
      panelToken: config.PANEL_TOKEN,
      webhook: { url: config.WORKER_WEBHOOK_URL, secret: config.EVOLUTION_WEBHOOK_SECRET },
    });
  });

  // Contrato de leitura WhatsApp (painel central): auth X-Panel-Token.
  await app.register(async (scope) => {
    registerReadRoutes(scope, { pool, panelToken: config.PANEL_TOKEN });
    // GET /whatsapp/board (CRM v3 Fase C): projeção das 5 colunas do kanban.
    registerBoardRoutes(scope, { pool, panelToken: config.PANEL_TOKEN });
    // Contrato group_v1: conversa de grupo INTERNO no workspace do cliente.
    registerGroupReadRoutes(scope, {
      pool,
      panelToken: config.PANEL_TOKEN,
      fetchInviteCode: (instance, jid) =>
        fetchGroupInviteCode({ baseUrl: config.EVOLUTION_API_URL, apiKey: config.EVOLUTION_API_KEY }, instance, jid),
    });
  });

  // Resumo semanal de contexto por cliente (Visão Geral do painel): auth X-Panel-Token.
  const weeklyContextLlm = buildWeeklyContextLlm();
  await app.register(async (scope) => {
    registerWeeklyContextRoutes(scope, { pool, panelToken: config.PANEL_TOKEN });
  });

  // Relatório semanal por WhatsApp: pré-visualização no painel (X-Panel-Token).
  const weeklyReportLlm = buildWeeklyReportLlm();
  await app.register(async (scope) => {
    registerWeeklyReportRoutes(scope, { pool, panelToken: config.PANEL_TOKEN });
  });

  // Contrato de ESCRITA WhatsApp (painel central): auth X-Panel-Token.
  await app.register(async (scope) => {
    registerWriteRoutes(scope, { pool, panelToken: config.PANEL_TOKEN });
    registerOpportunityRoutes(scope, { pool, panelToken: config.PANEL_TOKEN });
    registerTagRoutes(scope, { pool, panelToken: config.PANEL_TOKEN });
    registerLossReasonRoutes(scope, { pool, panelToken: config.PANEL_TOKEN });
    registerSettingsRoutes(scope, { pool, panelToken: config.PANEL_TOKEN });
    // Sugestões da IA nível 2 (§8) + insights semanais: leitura por membro,
    // aplicar/dispensar por admin — mesmo escopo de escrita das demais rotas
    // deste bloco.
    registerSuggestionRoutes(scope, { pool, panelToken: config.PANEL_TOKEN });
  });

  // Coleta de reuniões (Vexa): auth X-Panel-Token. Só registra se VEXA_* presentes.
  const meetingsEnabled = Boolean(config.VEXA_API_URL && config.VEXA_API_KEY);
  assertMeetingsCollectConfig(config, meetingsEnabled);
  if (meetingsEnabled) {
    await app.register(async (scope) => {
      registerMeetingsCollectRoutes(scope, {
        pool,
        panelToken: config.PANEL_TOKEN,
        collectDeps: buildMeetingsCollectDeps(),
      });
    });
  } else {
    app.log.info('meetings-collect: rotas NÃO registradas (VEXA_API_URL/KEY ausentes)');
  }
  // Quem-falou-quando enviado pelo bot da Vexa (ops/vexa/). Auth própria.
  if (meetingsEnabled && config.MEETINGS_SPEAKER_TOKEN) {
    await app.register(async (scope) => {
      registerSpeakerActivityRoute(scope, { pool, token: config.MEETINGS_SPEAKER_TOKEN! });
      registerBotSessionDeadRoute(scope, { pool, token: config.MEETINGS_SPEAKER_TOKEN! });
    });
  }

  // Leitura de reuniões (contrato meetings_read_v1): auth X-Panel-Token. Gate por env.
  assertMeetingsReadConfig(config, config.MEETINGS_READ_ENABLED);
  if (config.MEETINGS_READ_ENABLED) {
    await app.register(async (scope) => {
      registerMeetingsReadRoutes(scope, { pool, panelToken: config.PANEL_TOKEN, admissionTimeoutMin: config.MEETINGS_ADMISSION_TIMEOUT_MIN });
    });
    app.log.info('meetings-read: rotas registradas');
  } else {
    app.log.info('meetings-read: rotas NÃO registradas (MEETINGS_READ_ENABLED != true)');
  }

  // Atribuição de workspace (contrato attribution_v1): o sync de agenda do Bloquim
  // resolve cliente por domínio/título antes da reunião existir. Auth X-Panel-Token.
  // SEM gate de VEXA — atribuição não depende de coleta.
  await app.register(async (scope) => {
    registerAttributionRoutes(scope, { panelToken: config.PANEL_TOKEN });
  });
  app.log.info('attribution: rotas registradas');

  // Fail-fast ANTES de bindar/subir pollers: TRANSCRIBE_MODE≠off exige OPENAI + R2.
  // Se inválido, o processo sai limpo aqui (sem servidor no ar nem crons rodando).
  assertTranscribeConfig(config, r2Configured());
  assertWhatsappMediaConfig(config, r2Configured());
  assertMeetingSummaryConfig(config);

  // Aviso de queda ao PRÓPRIO número que caiu, pela Cloud API, com link de
  // reconexão travado no telefone. Números de workspace só com
  // CONNECTION_NOTIFY_NUMBERS=on; instância de sistema (saturno) pela vigia de
  // SYSTEM_INSTANCE_WATCH_JSON, que olha o store da Evolution — `state` sozinho
  // mente. Ligado ANTES do listen (junto com o handler da sonda logo abaixo):
  // `startDownNotify` só monta deps e sobe `setInterval`/`setTimeout` — nada
  // aqui depende do socket estar aberto, então mover pra antes não atrasa
  // `/health`.
  const probeStart = startDownNotify(pool, app.log);

  // Envio em LOTE dos avisos ao operador (fila ops_notify_queue, mig 070):
  // /ops-notify do painel, cópia do aviso de queda e avisos da sonda só
  // enfileiram — sem este flusher nada sai.
  startOpsFlusherFromConfig(pool, app.log);

  // Sonda da conta OpenAI (mig 071): avisa o operador na queda/volta e segura o
  // bot de reunião na sala enquanto a transcrição ao vivo está fora.
  startOpenAIHealth(pool, app.log);

  // Sonda de conexão (spec 2026-09-25-sonda-conexao-whatsapp-design.md §3, §11):
  // liga o RECEBIMENTO da sonda pelo webhook só quando `startDownNotify`
  // também ligou o loop de envio — MESMA decisão, MESMO objeto de Evolution
  // (devolvidos por `startDownNotify`, não reconstruídos aqui — review round 1,
  // item 3). Registrado ANTES de `app.listen`: `setOwnCloudProbeHandler` é
  // module-level em `webhook/routes.ts`, e o `/webhook` pode receber tráfego
  // assim que o socket abre — registrar depois deixaria uma janela em que uma
  // DM de recebimento da sonda chegaria com o handler ainda `null` e seria só
  // descartada como "own_cloud" sem casar o código (review round 1, item 4).
  // Com o modo 'off' (ou config inválida) `probeStart` é `null` e o handler
  // fica `null` — a porta anti-CRM (SEMPRE ligada) segue descartando a DM do
  // nosso Cloud sem tentar casar código nenhum.
  if (probeStart) {
    setOwnCloudProbeHandler((instance, code, key) =>
      handleProbeReceipt({ pool, log: app.log, evolution: probeStart.probeEvolution }, instance, code, key),
    );
  }

  await app.listen({ host: '0.0.0.0', port: config.PORT });
  app.log.info({ port: config.PORT }, 'semente-platform-worker up');

  if (!config.INTERNAL_API_SECRET) {
    app.log.warn('INTERNAL_API_SECRET ausente — escrita de lead/exposição via MCP será SEMPRE recusada (fail-closed).');
  }

  // Poller que processa pending_triggers (burst smoothing + quiet hours).
  // Substitui o trigger fire-and-forget inline do webhook handler.
  startTriggerPoller(app.log);

  // Dispatcher do outbox de eventos (expansão + entrega HTTP com retry/dead-letter).
  startOutboxDispatcher(app.log);

  // Cron que limpa holds expirados a cada 5 minutos.
  startHoldsCleanupCron(app.log);

  // Cron que reconcilia meetings com Google Calendar a cada 1h (detecta cancel/move pelo closer).
  startReconcileCron(app.log);

  // Scheduler noturno da Lua (memória): setInterval 60s, janela America/Sao_Paulo.
  // Self-check de LUA_ENABLED + janela a cada tick => iniciar sempre é seguro
  // (no-op enquanto desligado ou fora da janela 02h-05h local).
  startLuaScheduler(app.log);

  // Cron diário do import Fireflies (coleta contínua de transcrições de reunião):
  // tick 60s, claim por data em fireflies_import_runs, ~04:00 America/Sao_Paulo.
  // Self-check de FIREFLIES_IMPORT_ENABLED a cada tick => iniciar sempre é seguro.
  startFirefliesImportCron(app.log);

  // Cron que varre provisionamentos de WhatsApp vencidos (QR não escaneado):
  // remove a instância Evolution órfã + a linha de staging. Rede de segurança
  // anti-órfão (não depende do abort do painel).
  startProvisioningReaperCron(app.log, {
    pool,
    evolution: { baseUrl: config.EVOLUTION_API_URL, apiKey: config.EVOLUTION_API_KEY },
  });

  // Cron diário (04:30 BRT) dos grupos vinculados: subjects + roster + fotos + identidades.
  startGroupSyncCron(app.log, {
    pool,
    evolution: { baseUrl: config.EVOLUTION_API_URL, apiKey: config.EVOLUTION_API_KEY },
    avatarBudget: config.GROUP_AVATAR_BUDGET_PER_RUN,
    identityBudget: 50,
  });

  // Sweep de queda de conexão WhatsApp: alerta (painel + WhatsApp Saturno) quando um
  // número cai de 'connected' e fica fora do ar além do debounce. Idempotente por episódio.
  startConnectionAlertSweep(pool, app.log);

  // Keep-alive de presença: reafirma `unavailable` nas instâncias conectadas. Sem isso
  // o estado decai no servidor do WhatsApp e o CELULAR DO CLIENTE para de receber push
  // (quanto mais estável a sessão, pior — reconexão se auto-cura).
  startPresenceKeepalive(pool, app.log);

  // Serviço de transcrição de áudio (isolado). Pré-requisitos já validados acima.
  if (config.TRANSCRIBE_MODE === 'auto') {
    startTranscriptionPoller(app.log);
  } else {
    app.log.info({ mode: config.TRANSCRIBE_MODE }, 'transcrição: poller NÃO iniciado (modo != auto)');
  }

  // Mídia do WhatsApp além de áudio (imagem, vídeo, documento). Pré-requisitos
  // validados por assertWhatsappMediaConfig acima.
  if (config.WHATSAPP_MEDIA_MODE === 'on') {
    startWhatsappMediaPoller(app.log);
  } else {
    app.log.info({ mode: config.WHATSAPP_MEDIA_MODE }, 'whatsapp-media: poller NÃO iniciado (modo != on)');
  }
  // Expiração por idade dos arquivos de WhatsApp: DESLIGADA por decisão do owner
  // (2026-09-16) até o uso passar de 70% do orçamento e ele aprovar. Medir com
  // `node dist/cli/whatsapp-media-usage.js`.
  if (retentionEnabled(config.WHATSAPP_MEDIA_RETENTION_DAYS)) {
    startMediaRetentionPoller(app.log);
  } else {
    app.log.info({ days: config.WHATSAPP_MEDIA_RETENTION_DAYS }, 'whatsapp-media: expiração DESLIGADA');
  }

  // Digest de reunião por IA: resumo do card + pontos discutidos. Pré-requisitos
  // (chave presente quando o modo é 'auto') já validados por
  // assertMeetingSummaryConfig acima — aqui NÃO se re-checa a chave, para não
  // criar um segundo comportamento possível para o mesmo estado.
  // Áudio da reunião: cópia da gravação da Vexa pro R2. Sem coleta ou sem R2 não
  // há de onde nem pra onde copiar, então o modo 'auto' fica inerte e avisa.
  if (config.MEETINGS_AUDIO_MODE === 'auto' && meetingsEnabled && r2Configured()) {
    startMeetingsAudioPoller(app.log);
  } else {
    app.log.info({ mode: config.MEETINGS_AUDIO_MODE, meetingsEnabled, r2: r2Configured() }, 'meetings-audio: poller NÃO iniciado');
  }

  // Transcrição pela GRAVAÇÃO quando a ao vivo falha (mig 071). Exige coleta,
  // R2 (áudio do episódio) e a chave OpenAI.
  if (config.MEETINGS_RECOVERY_MODE === 'auto' && meetingsEnabled && r2Configured() && config.OPENAI_API_KEY) {
    startMeetingsRecoverPoller(app.log);
  } else {
    app.log.info({ mode: config.MEETINGS_RECOVERY_MODE, meetingsEnabled, r2: r2Configured() }, 'meetings-recover: poller NÃO iniciado');
  }

  if (config.WEEKLY_CONTEXT_MODE === 'auto' && weeklyContextLlm) {
    startWeeklyContextPoller({ pool, llm: weeklyContextLlm, effort: config.WEEKLY_CONTEXT_EFFORT, log: app.log });
    app.log.info({ provider: weeklyContextLlm.provider, model: weeklyContextLlm.model }, 'weekly-context: poller iniciado');
  } else {
    app.log.info({ mode: config.WEEKLY_CONTEXT_MODE, llm: Boolean(weeklyContextLlm) }, 'weekly-context: poller NÃO iniciado');
  }

  // Relatório semanal: 'dry-run' e 'auto' geram (segunda 08:00 SP); só 'auto' convida (W6).
  if (config.WEEKLY_REPORT_MODE !== 'off' && weeklyReportLlm) {
    startWeeklyReportPoller(pool, defaultWeeklyReportDeps(pool, weeklyReportLlm, { effort: config.WEEKLY_REPORT_EFFORT, log: app.log }));
    app.log.info({ mode: config.WEEKLY_REPORT_MODE, provider: weeklyReportLlm.provider, model: weeklyReportLlm.model }, 'weekly-report: poller iniciado');
  } else {
    app.log.info({ mode: config.WEEKLY_REPORT_MODE, llm: Boolean(weeklyReportLlm) }, 'weekly-report: poller NÃO iniciado');
  }

  if (config.MEETING_SUMMARY_MODE === 'auto') {
    const summaryLlm = buildSummaryLlm();
    startSummaryPoller({ llm: summaryLlm }, app.log);
    app.log.info({ provider: summaryLlm.provider, model: summaryLlm.model }, 'meeting-summary: poller iniciado');
  } else {
    app.log.info({ mode: config.MEETING_SUMMARY_MODE }, 'meeting-summary: poller NÃO iniciado (modo != auto)');
  }

  // Poller de coleta de reuniões (Vexa): varre collected_meetings ativas, detecta
  // inatividade/conclusão e importa episódio. Pré-requisitos já validados acima.
  if (meetingsEnabled) {
    startMeetingsCollectPoller(app.log);
  } else {
    app.log.info('meetings-collect: poller NÃO iniciado (VEXA_* ausentes)');
  }

  // CRM WhatsApp v3 (Fase B): poller de criação de oportunidade + job de
  // auto-perda por inatividade. Kill-switch CRM_PIPELINE_ENABLED (default ON) —
  // 'false' desliga os dois no boot, sem redeploy de código.
  if (config.CRM_PIPELINE_ENABLED) {
    startCreationPoller(pool);
    startAutoLossPoller(pool);
    startTagVocabularySync(pool);
    app.log.info('crm-pipeline: pollers de criação + auto-perda iniciados');

    // Runner do julgamento IA nível 1 (Fase D): tick horário + gate de janela
    // 03:00–04:00 BRT. Provedor por env (CRM_AI_PROVIDER/CRM_AI_MODEL, camada
    // src/llm/). Chave ausente/modelo incompatível: o motor de IA fica desligado
    // sem quebrar o boot dos demais pollers.
    try {
      const provider = buildJudgmentLlm();
      startJudgmentRunner(pool, provider, { log: app.log });
      app.log.info({ provider: provider.provider, model: provider.model }, 'crm-ai-judgment: runner iniciado (janela 03:00–04:00 BRT)');
    } catch (err) {
      app.log.warn({ err: (err as Error).message }, 'crm-ai-judgment: runner NÃO iniciado');
    }
    // Runner do motor de PADRÕES IA nível 2 (Fase E): domingo 04:00–05:00 BRT,
    // 1 call LLM maior/workspace/semana. CRM_AI_PATTERN_PROVIDER/_MODEL, fallback
    // no nível 1.
    try {
      const patternProvider = buildPatternLlm();
      startPatternPoller(pool, patternProvider, { log: app.log });
      app.log.info({ provider: patternProvider.provider, model: patternProvider.model }, 'crm-ai-pattern: poller iniciado (domingo 04:00–05:00 BRT)');
    } catch (err) {
      app.log.warn({ err: (err as Error).message }, 'crm-ai-pattern: poller NÃO iniciado');
    }
  } else {
    app.log.info('crm-pipeline: pollers NÃO iniciados (CRM_PIPELINE_ENABLED=false)');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
