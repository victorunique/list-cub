const encoder = new TextEncoder();

export function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function randomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export function randomId(prefix = ''): string {
  const token = randomToken(12);
  return prefix ? `${prefix}_${token}` : token;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(input));
  return bytesToHex(new Uint8Array(digest));
}

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return bytesToHex(new Uint8Array(sig));
}

export async function verifyHmacSha256Hex(
  secret: string,
  message: string,
  expectedHex: string,
): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/i.test(expectedHex)) {
    return false;
  }
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const sigBytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    sigBytes[i] = parseInt(expectedHex.slice(i * 2, i * 2 + 2), 16);
  }
  return crypto.subtle.verify('HMAC', key, sigBytes, encoder.encode(message));
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  if (aBytes.length !== bBytes.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) {
    diff |= aBytes[i]! ^ bBytes[i]!;
  }
  return diff === 0;
}

/**
 * Compute canonical HMAC-SHA-256 verifier for a client PBKDF2-derived credential key (TDD §2.1).
 */
export async function computeCredentialVerifier(
  pepper: string,
  params: {
    purpose: 'access' | 'admin' | 'list';
    targetId: string;
    salt: string;
    derivedKey: string;
    schemeVersion: number;
  },
): Promise<string> {
  const canonical = [
    'listcub-cred-v1',
    params.purpose,
    params.targetId,
    String(params.schemeVersion),
    params.salt,
    params.derivedKey,
  ].join('|');
  return hmacSha256Hex(pepper, canonical);
}

export async function verifyCredentialVerifier(
  pepper: string,
  params: {
    purpose: 'access' | 'admin' | 'list';
    targetId: string;
    salt: string;
    derivedKey: string;
    schemeVersion: number;
  },
  storedVerifierHex: string,
): Promise<boolean> {
  const canonical = [
    'listcub-cred-v1',
    params.purpose,
    params.targetId,
    String(params.schemeVersion),
    params.salt,
    params.derivedKey,
  ].join('|');
  return verifyHmacSha256Hex(pepper, canonical, storedVerifierHex);
}

export async function computeRecoveryVerifier(pepper: string, recoveryCode: string): Promise<string> {
  const normalized = recoveryCode.trim();
  return hmacSha256Hex(pepper, `listcub-recovery-v1|${normalized}`);
}

export async function verifyRecoveryVerifier(
  pepper: string,
  recoveryCode: string,
  storedVerifierHex: string,
): Promise<boolean> {
  const normalized = recoveryCode.trim();
  return verifyHmacSha256Hex(pepper, `listcub-recovery-v1|${normalized}`, storedVerifierHex);
}

export async function computeRequestFingerprint(
  pepper: string,
  action: string,
  scopeId: string,
  payload: unknown,
): Promise<string> {
  const canonical = JSON.stringify({ action, scopeId, payload });
  return hmacSha256Hex(pepper, `listcub-req-v1|${canonical}`);
}
