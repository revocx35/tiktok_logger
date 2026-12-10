import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context.js';

const IdParam = z.object({ id: z.string().regex(/^[0-9a-f]{24}$/) });

/**
 * Auto messages / streak keeper (tt/autoMessages.ts). Every route needs the owner's session; the writes also need the
 * CSRF token and a same-origin Origin (global hooks). Texts travel in JSON bodies only and are never logged or audited.
 */
export function registerAutoMessageRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { repo } = ctx;
  const write = { bodyLimit: 128 * 1024, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };

  app.get('/api/auto-messages', async () => ctx.auto.list());

  app.post('/api/auto-messages', write, async (req) => {
    const job = ctx.auto.create(req.body);
    repo.audit('auto_message_created', req.ip, `${job.chatIds.length} chats, ${job.schedule.kind}`);
    return job;
  });

  app.put('/api/auto-messages/:id', write, async (req) => {
    const { id } = IdParam.parse(req.params);
    const job = ctx.auto.update(id, req.body);
    repo.audit('auto_message_updated', req.ip, `${job.chatIds.length} chats, ${job.schedule.kind}${job.enabled ? '' : ', disabled'}`);
    return job;
  });

  app.delete('/api/auto-messages/:id', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const { id } = IdParam.parse(req.params);
    ctx.auto.remove(id);
    repo.audit('auto_message_deleted', req.ip);
    return { ok: true };
  });

  app.post('/api/auto-messages/:id/run', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const { id } = IdParam.parse(req.params);
    return ctx.auto.runNow(id);
  });
}
