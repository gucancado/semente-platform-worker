# Relatório semanal por WhatsApp — design

Data: 2026-11-30. Repos: `semente-platform-worker` (job, IA, envio) e `beeads-central-de-dados` (números de mídia, cadastro de destinatários).

## Intenção

Toda segunda, cada cliente ativo ganha um resumo semanal de métricas no formato do modelo do Gustavo (Meta, Google, WhatsApp, resumo geral, pergunta final). Quem recebe são membros da equipe, hoje **Lucas e Angelo**, que encaminham a mensagem ao grupo do cliente. No futuro, um cliente que pedir pode receber direto. O objetivo é tirar da mão do gestor a montagem manual (hoje feita por um agente com dezenas de chamadas de ferramenta por cliente) e gastar o mínimo de API e de IA.

## Objetivos

- Uma mensagem por cliente, **pronta para encaminhar**: sem nada interno, sem emoji, negrito com `*`.
- Uma mensagem à parte, só para o destinatário: **"Antes de enviar: pontos para conferir"** (saldo baixo, tag quebrada, conta parada, WhatsApp desconectado, salto atípico, divergência de investimento).
- Escolher, por workspace, quais membros recebem.
- Envio pelo número Cloud do Saturno.
- Previsão de custo e medição real no teste.

## Fora do escopo

- Envio direto ao grupo do cliente.
- Conversa com o Saturno sobre o relatório (pedir outra semana, corrigir número).
- Pinterest e Instagram orgânico no relatório (o modelo não os pede).

## Anti-objetivos

- Número calculado pela IA. Todo número sai do código; a IA só escreve texto.
- Mensagem com dado interno indo para o cliente por encaminhamento.
- Disputar o limite de chamadas do app Meta com a coleta noturna.

## Restrições

- **O Saturno envia SEMPRE pelo número Cloud, nunca pela Evolution.**
- Fora da janela de 24h o Cloud só entrega template aprovado, e **variável de template não aceita quebra de linha**. O relatório tem cerca de 25 linhas, então ele sai como texto livre DEPOIS que o destinatário abre a janela tocando no botão.
- O Bloquim não guarda telefone de usuário: o telefone do destinatário é cadastrado no painel.
- Os números de mídia saem dos MESMOS cálculos dos dashboards (RPCs `*_daily_totals` / `*_entities_aggregated`), para o relatório e o painel nunca divergirem.

## Abordagens

- **A. Números por código a partir do banco do painel, IA só escreve a leitura (ESCOLHIDA).** Zero chamada extra às APIs de anúncios, exceto 1 chamada de conferência de investimento por conta Meta. A IA custa perto do resumo da semana (cerca de US$ 0,03 por cliente).
- B. Números do Meta direto da Graph a cada relatório: fiel ao prompt atual, mas são umas 4 chamadas por conta, disputando cota com a coleta, e duplica o cálculo do painel.
- C. IA monta tudo pelas ferramentas (o prompt atual automatizado): US$ 0,30 a 1,00 por cliente, e o número sai do modelo de linguagem.

O Gustavo escolheu A porque economiza API e recursos. A regra do prompt atual ("Meta sempre pela API, nunca pelo painel") vinha de investimento incompleto e de uma conversão só por conta. Hoje o painel guarda o `actions` jsonb inteiro e corrigiu as campanhas arquivadas (08/2026). A conferência de investimento pela Graph cobre o risco que sobrou: divergência acima de 1% vai para "pontos para conferir".

## Fluxo

1. **Segunda 08:00 (SP)**, depois da coleta das 03:00, o job do worker gera os relatórios da semana fechada (segunda a domingo) de cada workspace com pelo menos um destinatário. Segue o molde do `weekly-context` (poller, serial, `llm_metrics` com agent `weekly-report`, regenera só o que falhou após 1h).
2. Para cada workspace:
   - busca no painel os números de mídia das duas semanas (endpoint interno, abaixo);
   - lê do próprio worker: `getStats` do WhatsApp das duas semanas (conversas novas, leads, qualificados, ganhas, etiquetas mais frequentes), status de conexão do número, digests de reunião da semana;
   - chama a IA UMA vez, com os números já calculados, e recebe JSON: `destaquesMeta[]`, `destaquesGoogle[]`, `leitura` (2 a 4 frases), `pergunta`, `pontosConferir[]`;
   - **o código monta a mensagem final** no formato do modelo: números, variações e seções vêm do código, e o texto da IA entra nos lugares dele. Seção sem fonte (cliente sem Google, sem WhatsApp) não aparece.
3. Depois que os relatórios de todos os workspaces do destinatário ficam prontos, ele recebe o **template de convite** (um por destinatário por semana, não por cliente): "Seus relatórios da semana {{1}} estão prontos. Posso te mandar?" com o botão de resposta rápida **Receber relatórios**. A variável é o período `dd/mm a dd/mm`. Categoria UTILITY.
4. **Toque no botão** → webhook Cloud (`type: "button"`, payload `weekly_report:<week_start>`) → interceptado ANTES do fluxo de inbox/trigger, como os comandos `!`: envia a mensagem "pontos para conferir" do destinatário (se houver ponto) e em seguida uma mensagem por cliente, em texto livre, em ordem alfabética. É idempotente pela linha de entrega: um segundo toque não reenvia.
5. Toque depois que a semana seguinte já foi gerada: manda a semana mais recente.

## Conversões por cliente

Config por workspace no painel (`weekly_report_config`, jsonb), semeada com a tabela do modelo:

- lista de conversões por plataforma: `{label, platform, actionType, campaignNameContains?}`. `campaignNameContains` restringe o investimento usado no custo daquela conversão (Tag Less, Pousada, Ludi), conforme a regra do modelo;
- flags: e-commerce (receita + ROAS), mostrar adições ao carrinho, somar contato pelo site + conversas (só NeuroImpulse);
- "Conversas iniciadas no WhatsApp" (`onsite_conversion.messaging_conversation_started_7d`) entra sempre no Meta.

O `actionType` do Meta usa o nome do painel (`purchase`, `lead`, `offsite_conversion.fb_pixel_custom`…), não o `fb_pixel_*` do prompt antigo. Isso resolve a regra de nunca somar `purchase` com `omni_purchase`. No Google o `actionType` é o nome da conversion action da conta, como no catálogo `client_conversion_metrics`. Os clientes que encerraram contrato (Bluma CF, CBV Pro, Clínica CBV) simplesmente não têm destinatário.

## Regras de cálculo (código)

Valem as do modelo: variação com uma casa, custo = investimento ÷ conversões do mesmo período e recorte, Google arredondado com aviso de atraso de atribuição, períodos de mesmo tamanho. Variação com base 0 aparece como "novo", nunca como infinito.

## "Pontos para conferir" (código + IA)

Gerados pelo código:

- saldo pré-pago com runway < 5 dias (`platform_balances`, mesma regra do chip);
- número de WhatsApp do workspace desconectado;
- conversão principal zerada com investimento > 0 (pega o "Google não registra compras desde 04/10");
- investimento da Graph diverge do banco em mais de 1%;
- evento que mais que dobra (ou cai mais de 60%) com investimento estável (±20%).

A IA pode acrescentar o que notar (por exemplo, disparo ativo da loja contado como contato recebido), mas não remove nada.

## Painel (beeads-central-de-dados)

- Migration nova (próximo número livre): `weekly_report_recipients (user_id pk [id do Bloquim, sem FK], name, phone E.164, active)`, `weekly_report_subscriptions (client_id, user_id)`, `weekly_report_config (client_id pk, config jsonb)`. RLS `tenant_select` nas tabelas tenant-bound.
- Tela **Relatório semanal** por cliente (admin): lista os membros do workspace no Bloquim com caixa "recebe", campo de telefone (o telefone é do usuário e vale para todos os workspaces) e a pré-visualização do último relatório gerado. Fica fora do modo público.
- `GET /api/internal/weekly-report/:workspaceId?since&until` com `X-Panel-Token` (mesmo padrão do vocabulário de tags): devolve destinatários, config, números de mídia das duas semanas (conta e campanha, por conversão configurada), saldos/runway e a conferência de investimento da Graph (1 chamada `insights` de conta por conta Meta, com o token que o web já tem).

## Worker (semente-platform-worker)

- Migration nova: `weekly_reports (workspace_id, week_start, status, message_text, checks jsonb, sources jsonb, tokens, cost_usd, error, generated_at)` e `weekly_report_deliveries (phone, week_start, invite_wamid, invite_status, clicked_at, sent_at, error)`.
- Template novo submetido à Meta e o id somado a `OWN_TEMPLATE_IDS` (senão o convite que chega numa instância Evolution vira conversa de lead).
- Parser Cloud passa a ler `button.payload`.
- Envs: `WEEKLY_REPORT_MODE` (`off` / `dry-run` / `auto`, nasce `off`), `WEEKLY_REPORT_PROVIDER` / `_MODEL` (default Sonnet 5.5, pela camada `src/llm/`), `WEEKLY_REPORT_TEST_TO` (com ela, todo envio vai só para esse número).
- CLI `weekly-report`: `--workspace=` / `--all`, `--dry-run` (gera e imprime, sem enviar, com custo), `--send-invite --to=`.

## Custo previsto (a confirmar no teste)

| Item | Unidade | Semana (11 clientes, 2 destinatários) | Mês |
|---|---|---|---|
| IA (Sonnet 5.5, ~6k tokens de entrada, ~1,5k de saída) | ~US$ 0,03 por cliente | ~US$ 0,30 | ~US$ 1,30 |
| Convite (template utility, Brasil) | ~US$ 0,008 por envio | ~US$ 0,02 | ~US$ 0,07 |
| Convite, se a Meta reclassificar como marketing | ~US$ 0,06 por envio | ~US$ 0,13 | ~US$ 0,55 |
| Relatórios em texto livre dentro da janela | grátis | 0 | 0 |
| Graph (conferência de investimento) | 1 chamada por conta | 11 chamadas | — |

Preços de WhatsApp a conferir na tabela da Meta no momento do teste; o custo de IA real sai de `llm_metrics`.

## Teste

1. Dry-run de todos os clientes: imprime as mensagens, a lista de conferência e o custo real por cliente. O Gustavo lê antes de qualquer envio.
2. Envio só para o **monitor de grupos B (553196039118)**, com `WEEKLY_REPORT_TEST_TO`: convite → o Gustavo toca no botão no celular → os relatórios chegam.
3. Conferência pelo worker: chegada na instância Evolution do B (`ws-a6908c04-24bd8aa8`, `chat/findMessages`), status de entrega do Cloud (`recordCloudStatuses`) e a linha de entrega com `clicked_at` / `sent_at`.
4. Só depois disso: cadastrar Lucas e Angelo e ligar `auto`.

## Decidido pelo Gustavo

- Abordagem A.
- Convite "posso te mandar os relatórios?" com botão "Receber relatórios".
- Destinatários: Lucas e Angelo, que encaminham; cliente direto no futuro.
- Teste no monitor de grupos B.

## Calls do Claude (corrigíveis)

- Horário: segunda 08:00 SP.
- Um convite por destinatário (não por cliente) e "pontos para conferir" numa mensagem separada.
- IA = Sonnet 5.5 (mesmo modelo do resumo da semana); a IA devolve JSON e o código monta a mensagem.
- Divergência acima de 1% e os limiares de "salto atípico" acima.
- Telefone cadastrado por usuário no painel, valendo para todos os workspaces.

- **WhatsApp com mais de um número no workspace:** soma todos os números conectados. "Conversas novas" = conversa CRIADA na semana, a mesma definição do card do dashboard de WhatsApp.
- **Conferência pela Graph compara o mesmo recorte do painel:** conta inteira quando não há `campaign_name_contains`; com filtro, soma as campanhas que casam com ele (nível campaign). O `campaignNameContains` das conversões não entra nessa conferência, que é só do investimento total. Conta com conexão própria (`platform_connections`) usa o token da conexão, decifrado com `PLATFORM_TOKEN_KEY`, que o web já tem; conexão `broken` pula a conferência e vira ponto para conferir.
- **Falha:** o convite sai às 10:00 com os relatórios prontos. O que falhou não é enviado e aparece em "pontos para conferir" ("relatório de X não foi gerado"). Gerar de novo depois não reenvia o convite: o próximo toque no botão (ou o CLI) manda o que faltou.
- **Quem pode assinar:** só membro do workspace no Bloquim, validado no servidor. Se Lucas ou Angelo não forem membros de algum cliente, eles são adicionados ao workspace no Bloquim, sem exceção no código.
- **Lista de clientes e conversões:** a tabela do Anexo é o seed. Cliente fora dela não tem config e só entra quando ganhar uma.

## Fica com o construtor

Nome exato do template, formato do JSON da IA e prompt, layout da tela, nomes de tabela, e se os números do endpoint saem de RPC nova ou de composição das existentes, desde que batam com os dashboards.

## Anexo — modelo do Gustavo (fonte do formato e do seed)

Prompt usado hoje para montar o relatório à mão. Formato da mensagem, regras de cálculo, conferências e a tabela de clientes saem daqui. As partes de FONTES (MCP Meta, ferramentas do Bloquim) ficam substituídas pela abordagem A.

### Clientes ativos e conversão principal

(Não incluir Bluma CF, CBV Pro e Clínica CBV: encerraram contrato.)

| Cliente | Conta Meta | Conversão principal Meta | Google | WhatsApp no Bloquim |
|---|---|---|---|---|
| Art Blue | act_1294369917982758 | Conversas | não tem | sim |
| Espaço Valentina | act_885239842208053 (fuso Los Angeles) | Vendas + receita + ROAS | Compras + receita + ROAS | não |
| Joias Kids | act_742073770178674 | Vendas + receita + ROAS (mostrar adições ao carrinho) | Compras (não registra desde 04/10, avisar) | não |
| Ludi Ateliê | act_1614480645353235 | Conversas + vendas no site | não tem | não |
| Mapuera Sport Fishing | act_872010063343248 | Cadastros | Formulários enviados | sim |
| Natura Lumina Salão | act_2277453189758981 | Conversas | não tem | sim |
| NeuroImpulse | act_1047504837029152 | Contatos via WhatsApp do site (fb_pixel_custom / BeeCttWpp) + conversas | Contatos WhatsApp + conversas + ligações | sim |
| Pousada Recanto de Moriá | act_704190373880114 | Contatos pelo site (fb_pixel_custom) + conversas | Conversões | sim |
| Rei dos Quadros | act_1170354563979210 | Vendas + receita + ROAS (e conversas, campanha Frete 72h) | Compras + receita + ROAS | sim |
| Tag Less | act_1218158741707567 | Cadastros + conversas | Cliques no WhatsApp + cadastros | não |
| Vem Curtir | act_809762311929679 | Inscrições | sem campanhas | não |

### Formato da mensagem (uma por cliente, SEM EMOJIS, negrito com *asteriscos*)

```
Oi, [nome do contato]! Resumo da semana (dd/mm a dd/mm)

*Meta Ads*
Investimento: R$ X (+/-Y%)
Alcance: X pessoas (+/-Y%) | Impressões: X (+/-Y%)
Cliques no link: X (+/-Y%)
[Conversão principal]: X (+/-Y%), custo por [conversão]: R$ X (+/-Y%)
Conversas iniciadas no WhatsApp: X (+/-Y%)
[E-commerce: Receita R$ X (+/-Y%) | ROAS Xx (antes Xx)]
- Destaques por campanha (2 a 4 linhas: campanha, resultado e custo)

*Google Ads*
Investimento: R$ X (+/-Y%)
Impressões: X (+/-Y%)
Cliques: X (+/-Y%)
[Conversão principal]: X (+/-Y%), custo por [conversão]: R$ X
[E-commerce: Receita e ROAS]

*WhatsApp* (só para clientes com WhatsApp conectado)
X conversas novas (+/-Y%), X leads, X qualificados e X vendas/agendamentos/reservas fechados.
Mais procurados: [etiquetas mais frequentes].

*Resumo geral*
Investimento total: R$ X (+/-Y%)
Resultado somado por tipo de conversão.
2 a 4 frases de leitura: o que mudou, a causa provável e o próximo passo.
Fechar com uma pergunta ao cliente (ex.: quantos agendaram, quantos pedidos entraram).
```

"[nome do contato]": nome do ponto focal do cliente, guardado em `weekly_report_config` (campo `contactName`). Sem ele, "Oi, pessoal!".

### Regras de cálculo

- Variação % = (atual - anterior) / anterior x 100, uma casa decimal.
- Custo por conversão = investimento / conversões da mesma consulta e período.
- Clientes com mais de um objetivo (Tag Less, Pousada, Ludi): o custo de cada objetivo usa só o investimento das campanhas daquele objetivo.
- Não somar tipos diferentes de conversão. Exceção: NeuroImpulse, contato pelo site + conversas.
- Google: arredondar conversões fracionadas e avisar que o Google registra vendas com atraso.
- Comparar sempre períodos de mesmo tamanho.

### Conferências

Saldo pré-pago < 5 dias, WhatsApp desconectado, separar disparo ativo de contato recebido (o classificador erra), saltos atípicos vão para "pontos para conferir", remarketing e compra julgados pelo objetivo.
