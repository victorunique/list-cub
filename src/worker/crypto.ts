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
 * Derive an internal HMAC signing key from ACCESS_PASSCODE so no separate SERVER_PEPPER secret is required.
 */
export async function deriveInternalSigningKey(accessPasscode: string): Promise<string> {
  return sha256Hex(`listcub-internal-hmac-v1|${accessPasscode}`);
}

/**
 * Compute a non-reversible fingerprint of ACCESS_PASSCODE to detect secret rotation in Cloudflare Dashboard.
 */
export async function computePasscodeFingerprint(accessPasscode: string): Promise<string> {
  return sha256Hex(`listcub-passcode-fp-v1|${accessPasscode}`);
}

/**
 * Constant-time verification of a submitted passcode against ACCESS_PASSCODE.
 * Hashing both inputs first prevents length-oracle timing leaks.
 */
export async function verifyPasscodeMatch(
  submitted: string,
  configured: string,
): Promise<boolean> {
  const [a, b] = await Promise.all([
    sha256Hex(`listcub-login-v1|${submitted}`),
    sha256Hex(`listcub-login-v1|${configured}`),
  ]);
  return timingSafeEqualStrings(a, b);
}

export async function computeRequestFingerprint(
  accessPasscode: string,
  action: string,
  scopeId: string,
  payload: unknown,
): Promise<string> {
  const key = await deriveInternalSigningKey(accessPasscode);
  const canonical = JSON.stringify({ action, scopeId, payload });
  return hmacSha256Hex(key, `listcub-req-v1|${canonical}`);
}
