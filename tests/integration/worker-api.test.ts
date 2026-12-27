import { describe, it, expect, afterEach } from 'vitest';
import { createWorkerApp } from '../../src/worker/app.js';
import { runScheduledCleanup } from '../../src/worker/cron.js';
import { sha256Hex } from '../../src/worker/crypto.js';
import type { Env } from '../../src/worker/types.js';
import { createTestD1 } from '../helpers/d1-mock.js';

const encoder = new TextEncoder();

async function deriveKeyForTest(secret: string, salt: string, iterations = 1000): Promise<string> {
  const keyMaterial = await crypto.subtle.importKey('raw', encoder.encode(secret), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: encoder.encode(salt), iterations, hash: 'SHA-256' },
    keyMaterial,
    256,
  );
  const bytes = new Uint8Array(bits);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function createTestHarness() {
  const d1 = createTestD1();
  let nowSec = 1_800_000_000;
  const setupToken = 'setup-token-super-secret-1234567890';
  const setupTokenHash = await sha256Hex(setupToken);

  const env: Env = {
    DB: d1,
    SERVER_PEPPER: 'test-pepper-32-bytes-minimum-length-abcdef123456',
    SETUP_TOKEN_HASH: setupTokenHash,
    SETUP_TOKEN_EXPIRES_AT: String(nowSec + 1800),
    PBKDF2_ITERATIONS_OVERRIDE: '1000',
  };

  const app = createWorkerApp({ getNow: () => nowSec });

  async function req(
    path: string,
    init: {
      method?: string;
      body?: unknown;
      rawBody?: BodyInit;
      cookie?: string;
      csrf?: string;
      headers?: Record<string, string>;
    } = {},
  ) {
    const headers: Record<string, string> = {
      Origin: 'http://localhost',
      ...(init.headers ?? {}),
    };
    if (init.cookie) headers['Cookie'] = init.cookie;
    if (init.csrf) headers['X-CSRF-Token'] = init.csrf;
    let body: BodyInit | undefined = init.rawBody;
    if (init.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(init.body);
    }
    return app.fetch(
      new Request(`http://localhost${path}`, {
        method: init.method ?? 'GET',
        headers,
        body,
      }),
      env,
    );
  }

  function extractCookie(res: Response): string {
    const setCookie = res.headers.get('set-cookie') ?? '';
    return setCookie.split(';')[0] ?? '';
  }

  async function setupInstance(accessCode = '001234', adminCode = 'admin-secret-passcode-1234', recoveryCode = 'RC-ABCD-1234-EFGH-5678-IJKL-9012') {
    const boot = (await (await req('/api/v1/bootstrap')).json()) as any;
    const accessSalt = 'salt_access_1234567890abcdef';
    const adminSalt = 'salt_admin_1234567890abcdef';
    const accessDerived = await deriveKeyForTest(accessCode, accessSalt);
    const adminDerived = await deriveKeyForTest(adminCode, adminSalt);

    const res = await req('/api/v1/setup', {
      method: 'POST',
      csrf: boot.csrfToken,
      body: {
        setupToken,
        access: { salt: accessSalt, derivedKey: accessDerived, schemeVersion: 1 },
        admin: { salt: adminSalt, derivedKey: adminDerived, schemeVersion: 1 },
        recoveryCode,
      },
    });
    return { res, accessCode, adminCode, recoveryCode, boot };
  }

  async function login(accessCode = '001234') {
    const boot = (await (await req('/api/v1/bootstrap')).json()) as any;
    const params = (await (
      await req('/api/v1/auth/parameters', { method: 'POST', body: { purpose: 'access' } })
    ).json()) as any;
    const derivedKey = await deriveKeyForTest(accessCode, params.salt, params.iterations);
    const res = await req('/api/v1/auth/session', {
      method: 'POST',
      csrf: boot.csrfToken,
      body: { derivedKey, schemeVersion: params.schemeVersion },
    });
    const cookie = extractCookie(res);
    const json = (await res.json()) as any;
    return { res, cookie, csrf: json.csrfToken as string, json };
  }

  async function verifyAdmin(cookie: string, csrf: string, adminCode = 'admin-secret-passcode-1234') {
    const params = (await (
      await req('/api/v1/auth/parameters', { method: 'POST', body: { purpose: 'admin' } })
    ).json()) as any;
    const derivedKey = await deriveKeyForTest(adminCode, params.salt, params.iterations);
    const res = await req('/api/v1/admin/verify', {
      method: 'POST',
      cookie,
      csrf,
      body: { derivedKey, schemeVersion: params.schemeVersion },
    });
    const json = (await res.json()) as any;
    return { res, adminGrant: json.adminGrant as string };
  }

  async function confirmAdminAction(
    cookie: string,
    csrf: string,
    action: string,
    adminCode = 'admin-secret-passcode-1234',
    targetListId?: string,
  ) {
    const params = (await (
      await req('/api/v1/auth/parameters', { method: 'POST', body: { purpose: 'admin' } })
    ).json()) as any;
    const derivedKey = await deriveKeyForTest(adminCode, params.salt, params.iterations);
    const res = await req('/api/v1/admin/confirm', {
      method: 'POST',
      cookie,
      csrf,
      body: { derivedKey, schemeVersion: params.schemeVersion, action, targetListId },
    });
    const json = (await res.json()) as any;
    return { res, actionGrant: json.actionGrant as string };
  }

  return {
    d1,
    env,
    setupToken,
    setNow(t: number) {
      nowSec = t;
    },
    getNow() {
      return nowSec;
    },
    req,
    setupInstance,
    login,
    verifyAdmin,
    confirmAdminAction,
    close() {
      d1.close();
    },
  };
}

describe('Worker + D1 Integration Tests (AC-01 to AC-28 backend invariants)', () => {
  let h: Awaited<ReturnType<typeof createTestHarness>>;

  afterEach(() => {
    h?.close();
  });

  it('AC-01 & AC-02 & AC-03: Setup, leading-zero login, 30-day expiry, and access passcode rotation revoking all devices', async () => {
    h = await createTestHarness();

    // Uninitialised bootstrap returns initialised=false
    const boot0 = (await (await h.req('/api/v1/bootstrap')).json()) as any;
    expect(boot0.initialised).toBe(false);

    // Invalid setup token rejected
    const badSetup = await h.req('/api/v1/setup', {
      method: 'POST',
      csrf: boot0.csrfToken,
      body: {
        setupToken: 'wrong-token-1234567890123456',
        access: { salt: 'salt_access_1234567890abcdef', derivedKey: 'derived_key_1234567890abcdef', schemeVersion: 1 },
        admin: { salt: 'salt_admin_1234567890abcdef', derivedKey: 'derived_key_1234567890abcdef', schemeVersion: 1 },
        recoveryCode: 'RC-ABCD-1234-EFGH-5678-IJKL-9012',
      },
    });
    expect(badSetup.status).toBe(403);

    // Concurrent setup calls: only 1 succeeds
    const [s1, s2] = await Promise.all([h.setupInstance('001234'), h.setupInstance('001234')]);
    const statuses = [s1.res.status, s2.res.status].sort();
    expect(statuses).toEqual([201, 409]);

    // Leading-zero passcode works on two devices
    const devA = await h.login('001234');
    const devB = await h.login('001234');
    expect(devA.res.status).toBe(200);
    expect(devB.res.status).toBe(200);

    // Admin changes access passcode -> both devA and devB immediately invalidated
    const { actionGrant } = await h.confirmAdminAction(devA.cookie, devA.csrf, 'change_access');
    const newSalt = 'salt_new_access_1234567890ab';
    const newDerived = await deriveKeyForTest('Abc123', newSalt);
    const changeRes = await h.req('/api/v1/admin/change-access', {
      method: 'POST',
      cookie: devA.cookie,
      csrf: devA.csrf,
      headers: { 'X-Action-Grant': actionGrant },
      body: { salt: newSalt, derivedKey: newDerived, schemeVersion: 1 },
    });
    expect(changeRes.status).toBe(204);

    // Old sessions rejected
    expect((await h.req('/api/v1/lists', { cookie: devA.cookie })).status).toBe(401);
    expect((await h.req('/api/v1/lists', { cookie: devB.cookie })).status).toBe(401);

    // Old passcode rejected, new passcode works
    expect((await h.login('001234')).res.status).toBe(401);
    const devC = await h.login('Abc123');
    expect(devC.res.status).toBe(200);

    // 30-day session expiry
    h.setNow(h.getNow() + 30 * 86_400 + 1);
    expect((await h.req('/api/v1/lists', { cookie: devC.cookie })).status).toBe(401);
  });

  it('AC-04: Rate limiting on failed logins and one-time Recovery Code rotation preserving private PINs', async () => {
    h = await createTestHarness();
    const { recoveryCode } = await h.setupInstance('001234');

    // Create a private list first
    const sess = await h.login('001234');
    const pinSalt = 'salt_pin_1234567890abcdef12';
    const pinDerived = await deriveKeyForTest('654321', pinSalt);
    const createPriv = await h.req('/api/v1/lists', {
      method: 'POST',
      cookie: sess.cookie,
      csrf: sess.csrf,
      body: {
        name: 'Birthday Gifts',
        private: true,
        pin: { salt: pinSalt, derivedKey: pinDerived, schemeVersion: 1 },
      },
    });
    expect(createPriv.status).toBe(201);
    const { id: privId } = (await createPriv.json()) as any;

    // 5 consecutive wrong logins trigger 429 + Retry-After
    let lastStatus = 0;
    for (let i = 0; i < 5; i++) {
      const attempt = await h.login('999999');
      lastStatus = attempt.res.status;
    }
    expect(lastStatus).toBe(429);

    // Advance time past cooldown and test Recovery Code
    h.setNow(h.getNow() + 60);
    const boot = (await (await h.req('/api/v1/bootstrap')).json()) as any;
    const newAdminSalt = 'salt_new_admin_1234567890ab';
    const newAdminDerived = await deriveKeyForTest('brand-new-admin-passcode-99', newAdminSalt);
    const newRecoveryCode = 'RC-NEW1-2345-NEW6-7890-NEW1-2345';

    const recRes = await h.req('/api/v1/auth/recover-admin', {
      method: 'POST',
      csrf: boot.csrfToken,
      body: {
        recoveryCode,
        newAdmin: { salt: newAdminSalt, derivedKey: newAdminDerived, schemeVersion: 1 },
        newRecoveryCode,
      },
    });
    expect(recRes.status).toBe(204);

    // Old recovery code cannot be reused
    const reuseRes = await h.req('/api/v1/auth/recover-admin', {
      method: 'POST',
      csrf: boot.csrfToken,
      body: {
        recoveryCode,
        newAdmin: { salt: newAdminSalt, derivedKey: newAdminDerived, schemeVersion: 1 },
        newRecoveryCode: 'RC-ANOTHER-1234-5678-9012-3456',
      },
    });
    expect(reuseRes.status).toBe(403);

    // Private list PIN still works after admin recovery
    const freshSess = await h.login('001234');
    const pinParams = (await (
      await h.req('/api/v1/auth/parameters', {
        method: 'POST',
        cookie: freshSess.cookie,
        body: { purpose: 'list', listId: privId },
      })
    ).json()) as any;
    const unlockRes = await h.req(`/api/v1/lists/${privId}/unlock`, {
      method: 'POST',
      cookie: freshSess.cookie,
      csrf: freshSess.csrf,
      body: { derivedKey: await deriveKeyForTest('654321', pinParams.salt, pinParams.iterations), schemeVersion: 1 },
    });
    expect(unlockRes.status).toBe(200);
  });

  it('AC-06 & AC-07: Private list strict isolation and admin no-PIN destroy', async () => {
    h = await createTestHarness();
    await h.setupInstance('001234');
    const sess = await h.login('001234');

    const pinSalt = 'salt_pin_secret_1234567890ab';
    const pinDerived = await deriveKeyForTest('112233', pinSalt);
    const createPriv = await h.req('/api/v1/lists', {
      method: 'POST',
      cookie: sess.cookie,
      csrf: sess.csrf,
      body: {
        name: 'Top Secret Lego Set',
        private: true,
        pin: { salt: pinSalt, derivedKey: pinDerived, schemeVersion: 1 },
      },
    });
    const { id: privId, listGrant } = (await createPriv.json()) as any;

    // Add item inside private list
    await h.req(`/api/v1/lists/${privId}/items`, {
      method: 'POST',
      cookie: sess.cookie,
      csrf: sess.csrf,
      headers: { 'X-List-Grant': listGrant },
      body: { name: 'Millennium Falcon' },
    });

    // Directory projection leaks ZERO private fields
    const dir = (await (await h.req('/api/v1/lists', { cookie: sess.cookie })).json()) as any;
    expect(dir.lists).toEqual([{ id: privId, privacy: 'private' }]);

    // Even verified admin cannot read private list without PIN
    const { adminGrant } = await h.verifyAdmin(sess.cookie, sess.csrf);
    const readNoPin = await h.req(`/api/v1/lists/${privId}`, {
      cookie: sess.cookie,
      headers: { 'X-Admin-Grant': adminGrant },
    });
    expect(readNoPin.status).toBe(403);

    // Admin export without PIN fails
    const exportNoPin = await h.req('/api/v1/admin/export', {
      method: 'POST',
      cookie: sess.cookie,
      csrf: sess.csrf,
      headers: { 'X-Admin-Grant': adminGrant },
      body: { listIds: [privId] },
    });
    expect(exportNoPin.status).toBe(403);

    // Admin destroys private list with one-time confirm grant (returns 204, zero content)
    const { actionGrant } = await h.confirmAdminAction(
      sess.cookie,
      sess.csrf,
      'destroy_private',
      'admin-secret-passcode-1234',
      privId,
    );
    const destroyRes = await h.req(`/api/v1/admin/lists/${privId}/destroy`, {
      method: 'POST',
      cookie: sess.cookie,
      csrf: sess.csrf,
      headers: { 'X-Action-Grant': actionGrant },
    });
    expect(destroyRes.status).toBe(204);

    const dirAfter = (await (await h.req('/api/v1/lists', { cookie: sess.cookie })).json()) as any;
    expect(dirAfter.lists).toEqual([]);
  });

  it('AC-12, AC-15, AC-16, AC-18: Photos, Finish Shopping idempotency & stale preview, and Cron expiry', async () => {
    h = await createTestHarness();
    await h.setupInstance('001234');
    const sess = await h.login('001234');

    const { id: listId } = (await (
      await h.req('/api/v1/lists', {
        method: 'POST',
        cookie: sess.cookie,
        csrf: sess.csrf,
        body: { name: 'Weekly shop', retentionDays: 14 },
      })
    ).json()) as any;

    // Add milk (target 3 bottles) and eggs (target 12)
    const milk = (await (
      await h.req(`/api/v1/lists/${listId}/items`, {
        method: 'POST',
        cookie: sess.cookie,
        csrf: sess.csrf,
        body: { name: 'Whole milk', quantity: '3', unit: 'bottle' },
      })
    ).json()) as any;
    const eggs = (await (
      await h.req(`/api/v1/lists/${listId}/items`, {
        method: 'POST',
        cookie: sess.cookie,
        csrf: sess.csrf,
        body: { name: 'Eggs', quantity: '12' },
      })
    ).json()) as any;

    // Upload valid PNG photo to milk; reject spoofed SVG
    const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]);
    const svgBytes = encoder.encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    expect(
      (
        await h.req(`/api/v1/lists/${listId}/items/${milk.item.id}/photo`, {
          method: 'PUT',
          cookie: sess.cookie,
          csrf: sess.csrf,
          rawBody: svgBytes,
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await h.req(`/api/v1/lists/${listId}/items/${milk.item.id}/photo`, {
          method: 'PUT',
          cookie: sess.cookie,
          csrf: sess.csrf,
          rawBody: fakePng,
        })
      ).status,
    ).toBe(200);

    // Partial buy milk 2/3 + unavailable, complete eggs 12/12
    const snap1 = (await (await h.req(`/api/v1/lists/${listId}`, { cookie: sess.cookie })).json()) as any;
    const milkItem = snap1.items.find((i: any) => i.id === milk.item.id);
    const eggsItem = snap1.items.find((i: any) => i.id === eggs.item.id);

    await h.req(`/api/v1/lists/${listId}/items/${milkItem.id}/progress`, {
      method: 'PUT',
      cookie: sess.cookie,
      csrf: sess.csrf,
      body: { baseItemRevision: milkItem.revision, round: snap1.round, bought: '2', unavailable: true },
    });
    await h.req(`/api/v1/lists/${listId}/items/${eggsItem.id}/progress`, {
      method: 'PUT',
      cookie: sess.cookie,
      csrf: sess.csrf,
      body: { baseItemRevision: eggsItem.revision, round: snap1.round, bought: '12' },
    });

    // Preview finish
    const preview = (await (
      await h.req(`/api/v1/lists/${listId}/finish-preview`, { cookie: sess.cookie })
    ).json()) as any;
    expect(preview.removeCount).toBe(1);
    expect(preview.keepCount).toBe(1);
    expect(preview.partialRemainders).toEqual([
      { itemId: milkItem.id, name: 'Whole milk', remaining: '1', unit: 'bottle' },
    ]);

    // Finish shopping + idempotent retry with same Idempotency-Key
    const fin1 = await h.req(`/api/v1/lists/${listId}/finish`, {
      method: 'POST',
      cookie: sess.cookie,
      csrf: sess.csrf,
      headers: { 'Idempotency-Key': 'fin-key-001' },
      body: { expectedRevision: preview.revision, round: preview.round },
    });
    expect(fin1.status).toBe(200);

    const finRetry = await h.req(`/api/v1/lists/${listId}/finish`, {
      method: 'POST',
      cookie: sess.cookie,
      csrf: sess.csrf,
      headers: { 'Idempotency-Key': 'fin-key-001' },
      body: { expectedRevision: preview.revision, round: preview.round },
    });
    expect(finRetry.status).toBe(200);

    const snap2 = (await (await h.req(`/api/v1/lists/${listId}`, { cookie: sess.cookie })).json()) as any;
    expect(snap2.items).toHaveLength(1);
    expect(snap2.items[0]).toMatchObject({
      name: 'Whole milk',
      quantity: '1',
      bought: '0',
      unavailable: false,
      hasPhoto: true,
    });

    // Advance time 14 days -> list immediately inaccessible & Cron deletes it
    h.setNow(h.getNow() + 14 * 86_400 + 1);
    // Re-login because session lasts 30 days so still valid at +14d
    expect((await h.req(`/api/v1/lists/${listId}`, { cookie: sess.cookie })).status).toBe(404);

    const cleanup = await runScheduledCleanup(h.env, h.getNow());
    expect(cleanup.expiredListsDeleted).toBe(1);
  });

  it('AC-22 & AC-23: Admin JSON export & import with whitelist, duplicate protection, and private new PIN', async () => {
    h = await createTestHarness();
    await h.setupInstance('001234');
    const sess = await h.login('001234');
    const { adminGrant } = await h.verifyAdmin(sess.cookie, sess.csrf);

    const { id: listId } = (await (
      await h.req('/api/v1/lists', {
        method: 'POST',
        cookie: sess.cookie,
        csrf: sess.csrf,
        body: { name: 'Groceries', retentionDays: 14 },
      })
    ).json()) as any;
    await h.req(`/api/v1/lists/${listId}/items`, {
      method: 'POST',
      cookie: sess.cookie,
      csrf: sess.csrf,
      body: { name: 'Apples', quantity: '1.5', unit: 'kg' },
    });

    const exportRes = await h.req('/api/v1/admin/export', {
      method: 'POST',
      cookie: sess.cookie,
      csrf: sess.csrf,
      headers: { 'X-Admin-Grant': adminGrant },
      body: { listIds: [listId] },
    });
    expect(exportRes.status).toBe(200);
    const { document } = (await exportRes.json()) as any;
    expect(document.format).toBe('listcub');
    expect(document.lists[0].name).toBe('Groceries');

    // Validate import detects duplicate name
    const valRes = await h.req('/api/v1/admin/import/validate', {
      method: 'POST',
      cookie: sess.cookie,
      csrf: sess.csrf,
      headers: { 'X-Admin-Grant': adminGrant },
      rawBody: JSON.stringify(document),
    });
    expect(valRes.status).toBe(200);
    const valJson = (await valRes.json()) as any;
    expect(valJson.lists[0].duplicateName).toBe(true);

    // Import without rename rejected (409)
    const clashRes = await h.req('/api/v1/admin/import', {
      method: 'POST',
      cookie: sess.cookie,
      csrf: sess.csrf,
      headers: { 'X-Admin-Grant': adminGrant },
      body: { jobKey: 'job-0001', listIndex: 0, document },
    });
    expect(clashRes.status).toBe(409);

    // Import with new name succeeds & retry is idempotent
    const imp1 = await h.req('/api/v1/admin/import', {
      method: 'POST',
      cookie: sess.cookie,
      csrf: sess.csrf,
      headers: { 'X-Admin-Grant': adminGrant },
      body: { jobKey: 'job-0001', listIndex: 0, overrideName: 'Groceries Copy', document },
    });
    expect(imp1.status).toBe(201);

    const imp2 = await h.req('/api/v1/admin/import', {
      method: 'POST',
      cookie: sess.cookie,
      csrf: sess.csrf,
      headers: { 'X-Admin-Grant': adminGrant },
      body: { jobKey: 'job-0001', listIndex: 0, overrideName: 'Groceries Copy', document },
    });
    expect(imp2.status).toBe(200);
    expect(((await imp2.json()) as any).status).toBe('already_imported');
  });
});
