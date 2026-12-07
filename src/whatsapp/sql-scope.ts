/**
 * src/whatsapp/sql-scope.ts
 *
 * Fragmentos SQL de escopo por workspace, compartilhados pelas queries de
 * agregação de WhatsApp (stats, timeseries, first-response). Casa neutra pra o
 * PRÓXIMO módulo de agregação herdar o padrão de escopo por CONSTRUÇÃO.
 *
 * Contexto: o vazamento cross-workspace que atingiu 3 módulos na Fase 2 nasceu
 * de cada módulo reescrever os LATERAL joins de whatsapp_groups/whatsapp_thread_meta
 * SEM o filtro de workspace — dois números de workspaces diferentes que
 * compartilham o mesmo identifier (JID) casavam o metadado um do outro. O
 * `stats.ts` já tinha o padrão certo (no byTag), mas ninguém o aplicou aos
 * outros laterais. Manter o fragmento canônico AQUI, e não colar de novo em cada
 * módulo, remove a chance de o próximo esquecer o filtro.
 */

/**
 * Subconjunto de números do workspace atual.
 *
 * ⚠️ CONTRATO POSICIONAL: assume `$1 = workspaceId` no array de params da query
 * consumidora (todas as queries de agregação de WhatsApp seguem essa convenção).
 * Todo LATERAL join de `whatsapp_groups`/`whatsapp_thread_meta` deve filtrar por
 * `whatsapp_number_id IN ${WORKSPACE_NUMBERS}` — senão, com `number_id` ausente
 * (agregado do workspace inteiro), casaria metadado de QUALQUER workspace que
 * compartilhe o mesmo identifier.
 */
export const WORKSPACE_NUMBERS = `(SELECT id FROM whatsapp_numbers WHERE workspace_id = $1)`;

/**
 * Conversas com oportunidade QUALIFICADA (colunas Qualificados e Ganhos do board,
 * inclusive as perdidas depois de qualificadas).
 *
 * Definição de "oportunidade" nas métricas: toda oportunidade é um lead, nem todo
 * lead é oportunidade. A ENTIDADE whatsapp_opportunities não serve de contagem: o
 * poller cria uma para toda conversa nova, ainda sem triagem. Por isso a métrica é
 * sempre `is_lead = TRUE AND identifier IN ${QUALIFIED_THREADS}`, contada sobre as
 * MESMAS conversas dos leads — o subconjunto vale por construção.
 *
 * Subquery não correlacionada de propósito (hashed subplan, roda uma vez).
 * ⚠️ CONTRATO POSICIONAL: `$1 = workspaceId`, `$2 = numberId | null`.
 */
export const QUALIFIED_THREADS = `(
  SELECT o.identifier FROM whatsapp_opportunities o
   WHERE o.workspace_id = $1
     AND ($2::int IS NULL OR o.whatsapp_number_id = $2)
     AND (o.is_qualified = TRUE OR o.status = 'ganho')
     AND (o.loss_reason IS DISTINCT FROM 'nao_lead')
)`;

// NOTA (follow-up): o predicado de `kind` (dm/group/all) também está repetido à
// mão em stats.ts, timeseries.ts e first-response.ts, mas NÃO consolida como uma
// constante única: o índice do param varia ($5 em first-response, $6 em
// stats/timeseries) e o alias da coluna has_author também (a/tk). Consolidá-lo
// exigiria um helper gerador `kindPredicate(param, alias)` + migrar os 5 call
// sites de SQL de produção, com validação pelos testes DB-gated. Fica pro dia em
// que houver um 4º consumidor — aí o custo se paga. Diferente do escopo de
// workspace acima, o predicado de kind nunca foi fonte de bug.
