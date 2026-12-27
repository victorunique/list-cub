import { ErrorCode, type ApiErrorBody, type ErrorCodeType } from '@contracts/index';

export class ApiClientError extends Error {
  status: number;
  code: ErrorCodeType;
  retryAfter?: number;
  details?: Record<string, unknown>;

  constructor(
    status: number,
    code: ErrorCodeType,
    retryAfter?: number,
    details?: Record<string, unknown>,
  ) {
    super(mapErrorMessage(code, retryAfter, details));
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
    this.details = details;
  }
}

export function mapErrorMessage(
  code: ErrorCodeType,
  retryAfter?: number,
  details?: Record<string, unknown>,
): string {
  if (typeof details?.message === 'string' && details.message.length > 0) {
    return details.message;
  }
  switch (code) {
    case ErrorCode.RATE_LIMITED:
      return retryAfter
        ? `Too many attempts. Try again in ${retryAfter} seconds.`
        : 'Too many attempts. Please wait a moment and try again.';
    case ErrorCode.SESSION_EXPIRED:
      return 'Your session has ended. Please unlock ListCub again.';
    case ErrorCode.NOT_AUTHORISED:
      return 'That passcode or permission is not valid.';
    case ErrorCode.RESOURCE_UNAVAILABLE:
      return 'This list or item is no longer available.';
    case ErrorCode.ITEM_CHANGED:
      return 'This item changed on another device. Refresh and try again.';
    case ErrorCode.ROUND_CHANGED:
      return 'Shopping was finished on another device. Review the latest list.';
    case ErrorCode.REVIEW_REQUIRED:
      return 'This list has changed. Review it again.';
    case ErrorCode.INVALID_QUANTITY:
      return 'Enter a valid positive number with up to 3 decimal places.';
    case ErrorCode.PHOTO_TOO_LARGE:
      return 'That photo is still too large after compression (limit 512 KiB). Try another photo.';
    case ErrorCode.UNSUPPORTED_MEDIA:
      return 'Unsupported image format. Please choose a JPEG, PNG, or WebP photo.';
    case ErrorCode.ALREADY_INITIALISED:
      return 'ListCub is already set up on this instance.';
    case ErrorCode.STORAGE_FULL:
      return 'Storage is full. Remove old photos or lists and try again.';
    default:
      return 'Couldn’t save this change. Please try again.';
  }
}

class ApiClient {
  private csrfToken = '';

  setCsrfToken(token: string): void {
    this.csrfToken = token;
  }

  getCsrfToken(): string {
    return this.csrfToken;
  }

  async request<T>(
    path: string,
    options: {
      method?: string;
      body?: unknown;
      rawBody?: BodyInit;
      headers?: Record<string, string>;
      listGrant?: string;
      adminGrant?: string;
      actionGrant?: string;
      idempotencyKey?: string;
      etag?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ status: number; data: T; etag: string | null }> {
    const method = options.method ?? 'GET';
    const headers: Record<string, string> = {
      ...(options.headers ?? {}),
    };
    if (this.csrfToken && method !== 'GET' && method !== 'HEAD') {
      headers['X-CSRF-Token'] = this.csrfToken;
    }
    if (options.listGrant) headers['X-List-Grant'] = options.listGrant;
    if (options.adminGrant) headers['X-Admin-Grant'] = options.adminGrant;
    if (options.actionGrant) headers['X-Action-Grant'] = options.actionGrant;
    if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;
    if (options.etag) headers['If-None-Match'] = options.etag;

    let body: BodyInit | undefined = options.rawBody;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }

    const res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers,
      body,
      signal: options.signal,
    });

    const etag = res.headers.get('etag');

    if (res.status === 204 || res.status === 304) {
      return { status: res.status, data: undefined as T, etag };
    }

    const contentType = res.headers.get('content-type') ?? '';
    if (!res.ok) {
      if (contentType.includes('application/json')) {
        const errJson = (await res.json().catch(() => null)) as ApiErrorBody | null;
        if (errJson?.error?.code) {
          throw new ApiClientError(
            res.status,
            errJson.error.code,
            errJson.error.retryAfter,
            errJson.error.details,
          );
        }
      }
      throw new ApiClientError(res.status, ErrorCode.TEMPORARILY_UNAVAILABLE);
    }

    const data = (contentType.includes('application/json') ? await res.json() : await res.blob()) as T;
    return { status: res.status, data, etag };
  }
}

export const api = new ApiClient();
