import type { Context } from 'hono';
import { ErrorCode, type ErrorCodeType, type ApiErrorBody } from '../contracts/index.js';
import { hmacSha256Hex, verifyHmacSha256Hex } from './crypto.js';
import type { AppVariables, Env } from './types.js';

export type AppContext = Context<{ Bindings: Env; Variables: AppVariables }>;

export const SESSION_COOKIE_PROD = '__Host-listcub';
export const SESSION_COOKIE_DEV = 'listcub_session';
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
export const ADMIN_GRANT_TTL_SECONDS = 5 * 60; // 5 minutes
export const LIST_GRANT_TTL_SECONDS = 15 * 60; // 15 minutes
export const ACTION_GRANT_TTL_SECONDS = 60; // 60 seconds

export function isHttpsRequest(c: AppContext): boolean {
  const url = new URL(c.req.url);
  if (url.protocol === 'https:') return true;
  const proto = c.req.header('x-forwarded-proto');
  return proto === 'https';
}

export function getSessionCookieName(c: AppContext): string {
  return isHttpsRequest(c) ? SESSION_COOKIE_PROD : SESSION_COOKIE_DEV;
}

export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      result[key] = decodeURIComponent(val);
    }
  }
  return result;
}

export function getSessionTokenFromRequest(c: AppContext): string | null {
  const cookies = parseCookieHeader(c.req.header('cookie'));
  return cookies[SESSION_COOKIE_PROD] ?? cookies[SESSION_COOKIE_DEV] ?? null;
}

export function setSessionCookieHeader(c: AppContext, rawToken: string): void {
  const https = isHttpsRequest(c);
  const name = https ? SESSION_COOKIE_PROD : SESSION_COOKIE_DEV;
  const parts = [
    `${name}=${encodeURIComponent(rawToken)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (https) {
    parts.push('Secure');
  }
  c.header('Set-Cookie', parts.join('; '), { append: true });
}

export function clearSessionCookieHeader(c: AppContext): void {
  const https = isHttpsRequest(c);
  const names = https ? [SESSION_COOKIE_PROD] : [SESSION_COOKIE_PROD, SESSION_COOKIE_DEV];
  for (const name of names) {
    const parts = [`${name}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
    if (name === SESSION_COOKIE_PROD || https) {
      parts.push('Secure');
    }
    c.header('Set-Cookie', parts.join('; '), { append: true });
  }
}

export function apiError(
  c: AppContext,
  status: number,
  code: ErrorCodeType,
  extras?: { retryAfter?: number; fields?: Record<string, string>; details?: Record<string, unknown> },
): Response {
  const body: ApiErrorBody = {
    error: {
      code,
      requestId: c.get('requestId'),
      ...(extras?.retryAfter !== undefined ? { retryAfter: extras.retryAfter } : {}),
      ...(extras?.fields ? { fields: extras.fields } : {}),
      ...(extras?.details ? { details: extras.details } : {}),
    },
  };
  if (extras?.retryAfter !== undefined) {
    c.header('Retry-After', String(extras.retryAfter));
  }
  return c.json(body, status as 400);
}

/**
 * Validate same-origin for all state-changing requests (TDD §2.2).
 */
export function verifyRequestOrigin(c: AppContext): boolean {
  const origin = c.req.header('origin');
  const reqUrl = new URL(c.req.url);
  if (!origin) {
    // Allow non-browser test clients only when Sec-Fetch-Site is absent AND no cross-site header
    const fetchSite = c.req.header('sec-fetch-site');
    if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
      return false;
    }
    return true;
  }
  if (origin === reqUrl.origin) {
    return true;
  }
  const configured = (c.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return configured.includes(origin);
}

/**
 * Stateless HMAC-signed CSRF token bound to sessionHash (or 'pre-session') and issued timestamp.
 */
export async function issueCsrfToken(
  pepper: string,
  subject: string,
  nowSec: number,
): Promise<string> {
  const payload = `${nowSec}.${subject.slice(0, 16)}`;
  const sig = await hmacSha256Hex(pepper, `listcub-csrf-v1|${subject}|${nowSec}`);
  return `${payload}.${sig}`;
}

export async function verifyCsrfToken(
  c: AppContext,
  subject: string,
): Promise<boolean> {
  const token = c.req.header('x-csrf-token');
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const ts = Number(parts[0]);
  const sig = parts[2]!;
  if (!Number.isInteger(ts)) return false;
  const now = c.get('now');
  // Valid for up to 24 hours
  if (now - ts > 86_400 || ts - now > 300) {
    return false;
  }
  return verifyHmacSha256Hex(c.env.SERVER_PEPPER, `listcub-csrf-v1|${subject}|${ts}`, sig);
}

export function getClientSourceKey(c: AppContext): string {
  return (
    c.req.header('cf-connecting-ip') ??
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ??
    'local'
  );
}

export function requireMutationHeaders(c: AppContext): Response | null {
  if (!verifyRequestOrigin(c)) {
    return apiError(c, 403, ErrorCode.NOT_AUTHORISED);
  }
  return null;
}
