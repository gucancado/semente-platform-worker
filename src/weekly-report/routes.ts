/**
 * src/weekly-report/routes.ts — pré-visualização do relatório semanal no painel.
 * Auth: X-Panel-Token (comparação em tempo constante).
 *
 *   GET /weekly-reports/:workspaceId/latest → { weekStart, status, messageText, checks, generatedAt } | 404
 */
import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { latestReport } from './db.js';

function tokenOk(got: unknown, want: string): boolean {
  if (typeof got !== 'string' || !want) return false;
  const a = Buffer.from(got);
  const b = Buffer.from(want);
  // Tamanho ANTES: timingSafeEqual lança com buffers de tamanhos diferentes.
  return a.length === b.length && timingSafeEqual(a, b);
}

export function registerWeeklyReportRoutes(app: FastifyInstance, deps: { pool: Pool; panelToken: string }): void {
  app.get('/weekly-reports/:workspaceId/latest', async (req: any, reply) => {
    if (!tokenOk(req.headers['x-panel-token'], deps.panelToken)) return reply.code(401).send({ error: 'unauthorized' });
    const r = await latestReport(deps.pool, String(req.params.workspaceId));
    if (!r) return reply.code(404).send({ error: 'not_found' });
    return reply.send({
      weekStart: r.week_start,
      status: r.status,
      messageText: r.message_text,
      checks: Array.isArray(r.checks) ? r.checks : [],
      generatedAt: r.generated_at.toISOString(),
    });
  });
}
