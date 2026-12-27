import { createWorkerApp } from './app.js';
import { runScheduledCleanup } from './cron.js';
import type { Env } from './types.js';

const app = createWorkerApp();

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(runScheduledCleanup(env));
  },
};
