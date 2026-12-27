import type { Context } from 'hono';
import { ErrorCode, type ErrorCodeType, type ApiErrorBody } from '../contracts/index.js';
import { deriveInternalSigningKey, hmacSha256Hex, verifyHmacSha256Hex } from './crypto.js';
import type { AppVariables, Env } from './types.js';

export type AppContext = Context<{ Bindings: Env; Variables: AppVariables }>;

export const SESSION_COOKIE_PROD = '__Host-listcub';
export const SESSION_COOKIE_DEV = 'listcub_session';
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

export function isHttpsRequest(c: AppContext): boolean {
  const url = new URL(c.req.url);
  if (url.protocol === 'https:') return true;
  const proto = c.req.header('x-forwarded-proto');
  return proto === 'https';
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

export function verifyRequestOrigin(c: AppContext): boolean {
  const origin = c.req.header('origin');
  const reqUrl = new URL(c.req.url);
  if (!origin) {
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

export async function issueCsrfToken(
  accessPasscode: string,
  subject: string,
  nowSec: number,
): Promise<string> {
  const key = await deriveInternalSigningKey(accessPasscode);
  const payload = `${nowSec}.${subject.slice(0, 16)}`;
  const sig = await hmacSha256Hex(key, `listcub-csrf-v1|${subject}|${nowSec}`);
  return `${payload}.${sig}`;
}

export async function verifyCsrfToken(c: AppContext, subject: string): Promise<boolean> {
  const token = c.req.header('x-csrf-token');
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const ts = Number(parts[0]);
  const sig = parts[2]!;
  if (!Number.isInteger(ts)) return false;
  const now = c.get('now');
  if (now - ts > 86_400 || ts - now > 300) {
    return false;
  }
  const key = await deriveInternalSigningKey(c.env.ACCESS_PASSCODE);
  return verifyHmacSha256Hex(key, `listcub-csrf-v1|${subject}|${ts}`, sig);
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
