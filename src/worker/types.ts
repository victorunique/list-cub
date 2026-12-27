export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  ACCESS_PASSCODE: string;
  ALLOWED_ORIGINS?: string;
  MAX_LOGIN_ATTEMPTS?: string;
}

export interface SessionContext {
  tokenHash: string;
  epoch: number;
  expiresAt: number;
  authEpoch: number;
  publicRev: number;
  cachePartition: string;
  defaultDays: number | null;
}

export type AppVariables = {
  requestId: string;
  now: number;
  session?: SessionContext;
};
