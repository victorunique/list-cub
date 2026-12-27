export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  SERVER_PEPPER: string;
  SETUP_TOKEN_HASH?: string;
  SETUP_TOKEN_EXPIRES_AT?: string;
  ALLOWED_ORIGINS?: string;
  PBKDF2_ITERATIONS_OVERRIDE?: string;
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
