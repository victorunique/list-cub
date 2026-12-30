import { Hono } from 'hono';
import { ErrorCode } from '../contracts/index.js';
import { randomId } from './crypto.js';
import { apiError } from './http.js';
import { authRoutes } from './routes/auth.js';
import { itemsRoutes } from './routes/items.js';
import { listsRoutes } from './routes/lists.js';
import { transferRoutes } from './routes/transfer.js';
import type { AppVariables, Env } from './types.js';

export function createWorkerApp(options: { getNow?: () => number } = {}) {
  const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  // Request context & security headers
  app.use('*', async (c, next) => {
    const requestId = randomId('req');
    c.set('requestId', requestId);
    c.set('now', options.getNow ? options.getNow() : Math.floor(Date.now() / 1000));

    await next();

    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'no-referrer');
    if (c.req.path.startsWith('/api/')) {
      c.header('Cache-Control', 'private, no-store');
    }
  });

  // Mount v1 API routes
  const api = new Hono<{ Bindings: Env; Variables: AppVariables }>();
  api.route('/', authRoutes);
  api.route('/', listsRoutes);
  api.route('/', itemsRoutes);
  api.route('/', transferRoutes);

  app.route('/api/v1', api);

  // Never fall back unmatched /api/* requests to the SPA shell (TDD §1.1)
  app.all('/api/*', (c) => apiError(c, 404, ErrorCode.RESOURCE_UNAVAILABLE));

  // Global error boundary (never leak DB errors or user inputs)
  app.onError((_err, c) => {
    return apiError(c, 500, ErrorCode.TEMPORARILY_UNAVAILABLE);
  });

  // Static Assets fallback with strict CSP on HTML documents
  app.all('*', async (c) => {
    if (!c.env.ASSETS) {
      return c.text('Not Found', 404);
    }
    const resp = await c.env.ASSETS.fetch(c.req.raw);
    const headers = new Headers(resp.headers);
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('X-Frame-Options', 'DENY');
    headers.set('Referrer-Policy', 'no-referrer');
    const contentType = headers.get('content-type') ?? '';
    if (contentType.includes('text/html')) {
      headers.set(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'",
      );
      headers.set('Cache-Control', 'no-cache');
    }
    return new Response(resp.body, {
      status: resp.status,
      statusText: resp.statusText,
      headers,
    });
  });

  return app;
}
