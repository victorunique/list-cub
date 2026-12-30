import { describe, it, expect, afterEach } from 'vitest';
import { createWorkerApp } from '../../src/worker/app.js';
import { runScheduledCleanup } from '../../src/worker/cron.js';
import type { Env } from '../../src/worker/types.js';
import { createTestD1 } from '../helpers/d1-mock.js';

const encoder = new TextEncoder();

function createTestHarness(initialPasscode = '001234') {
  const d1 = createTestD1();
  let nowSec = 1_800_000_000;

  const env: Env = {
    DB: d1,
    ACCESS_PASSCODE: initialPasscode,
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

  async function login(passcode = env.ACCESS_PASSCODE) {
    const boot = (await (await req('/api/v1/bootstrap')).json()) as any;
    const res = await req('/api/v1/auth/session', {
      method: 'POST',
      csrf: boot.csrfToken,
      body: { passcode },
    });
    const cookie = extractCookie(res);
    const json = (await res.json()) as any;
    return { res, cookie, csrf: json.csrfToken as string, json };
  }

  return {
    d1,
    env,
    setNow(t: number) {
      nowSec = t;
    },
    getNow() {
      return nowSec;
    },
    setPasscode(next: string) {
      env.ACCESS_PASSCODE = next;
    },
    req,
    login,
    close() {
      d1.close();
    },
  };
}

describe('Worker + D1 Integration Tests (Simplified Single-Role & ACCESS_PASSCODE)', () => {
  let h: ReturnType<typeof createTestHarness>;

  afterEach(() => {
    h?.close();
  });

  it('Auto-initialises on first bootstrap, supports leading-zero login, 30-day expiry, and auto-revokes all sessions when ACCESS_PASSCODE rotates', async () => {
    h = createTestHarness('001234');

    // First bootstrap auto-initialises instance(id=1) without any setup wizard
    const bootRes = await h.req('/api/v1/bootstrap');
    expect(bootRes.status).toBe(200);
    const boot = (await bootRes.json()) as any;
    expect(boot.authenticated).toBe(false);
    expect(boot.csrfToken).toBeTruthy();

    // Two devices log in with leading-zero passcode
    const devA = await h.login('001234');
    const devB = await h.login('001234');
    expect(devA.res.status).toBe(200);
    expect(devB.res.status).toBe(200);

    // Wrong passcode rejected
    expect((await h.login('1234')).res.status).toBe(401);

    // Deployer updates ACCESS_PASSCODE in Cloudflare Dashboard -> both old sessions immediately invalidated
    h.setPasscode('Family!2026');
    expect((await h.req('/api/v1/lists', { cookie: devA.cookie })).status).toBe(401);
    expect((await h.req('/api/v1/lists', { cookie: devB.cookie })).status).toBe(401);

    // Old passcode rejected, new passcode works
    expect((await h.login('001234')).res.status).toBe(401);
    const devC = await h.login('Family!2026');
    expect(devC.res.status).toBe(200);

    // 30-day session expiry
    h.setNow(h.getNow() + 30 * 86_400 + 1);
    expect((await h.req('/api/v1/lists', { cookie: devC.cookie })).status).toBe(401);
  });

  it('Returns 503 configuration hint when ACCESS_PASSCODE is missing or too short', async () => {
    h = createTestHarness('');
    const res = await h.req('/api/v1/bootstrap');
    expect(res.status).toBe(503);
    const json = (await res.json()) as any;
    expect(json.error.details.message).toContain('ACCESS_PASSCODE');
  });

  it('Enforces 5-attempt progressive lockout (15m -> 1h), reports remainingAttempts & /bootstrap loginThrottle, blocks even valid passcode during lockout, and auto-clears on ACCESS_PASSCODE change', async () => {
    h = createTestHarness('001234');

    // Failures 1..4 return 401 with remainingAttempts 4, 3, 2, 1
    for (let i = 1; i <= 4; i++) {
      const attempt = await h.login('wrong-pass');
      expect(attempt.res.status).toBe(401);
      expect(attempt.json.error.details.remainingAttempts).toBe(5 - i);
      expect(attempt.json.error.details.maxAttempts).toBe(5);
    }

    // 5th failure immediately locks for 15 minutes (900s)
    const fifth = await h.login('wrong-pass');
    expect(fifth.res.status).toBe(429);
    expect(fifth.json.error.retryAfter).toBe(900);
    expect(fifth.json.error.details.remainingAttempts).toBe(0);

    // /bootstrap reports active lockout so page reload preserves disabled countdown
    const bootLocked = (await (await h.req('/api/v1/bootstrap')).json()) as any;
    expect(bootLocked.loginThrottle).toEqual({
      maxAttempts: 5,
      remainingAttempts: 0,
      retryAfter: 900,
    });

    // Even the correct passcode is blocked while locked out
    const blockedValid = await h.login('001234');
    expect(blockedValid.res.status).toBe(429);

    // Advance past 15m -> 6th failure escalates lockout to 1 hour (3600s)
    h.setNow(h.getNow() + 901);
    const sixth = await h.login('wrong-pass');
    expect(sixth.res.status).toBe(429);
    expect(sixth.json.error.retryAfter).toBe(3600);

    // Changing ACCESS_PASSCODE in Cloudflare auto-clears lockout so owner can log in immediately
    h.setPasscode('NewSecret!2026');
    const unlocked = await h.login('NewSecret!2026');
    expect(unlocked.res.status).toBe(200);
  });

  it('Photos, Finish Shopping idempotency, Cron expiry, and Settings/Purge work under single user role', async () => {
    h = createTestHarness('001234');
    const sess = await h.login('001234');

    // Update default retention directly via PATCH /settings
    const setRes = await h.req('/api/v1/settings', {
      method: 'PATCH',
      cookie: sess.cookie,
      csrf: sess.csrf,
      body: { defaultRetentionDays: 7 },
    });
    expect(setRes.status).toBe(200);

    const { id: listId } = (await (
      await h.req('/api/v1/lists', {
        method: 'POST',
        cookie: sess.cookie,
        csrf: sess.csrf,
        body: { name: 'Weekly shop', retentionDays: 14 },
      })
    ).json()) as any;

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

    // Upload valid PNG photo; reject SVG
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

    const preview = (await (
      await h.req(`/api/v1/lists/${listId}/finish-preview`, { cookie: sess.cookie })
    ).json()) as any;
    expect(preview.removeCount).toBe(1);
    expect(preview.keepCount).toBe(1);

    // Finish shopping + idempotent retry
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

    // Advance 14 days -> API immediately rejects & Cron deletes
    h.setNow(h.getNow() + 14 * 86_400 + 1);
    expect((await h.req(`/api/v1/lists/${listId}`, { cookie: sess.cookie })).status).toBe(404);
    const cleanup = await runScheduledCleanup(h.env, h.getNow());
    expect(cleanup.expiredListsDeleted).toBe(1);
  });

  it('JSON export & import work directly for any signed-in user with duplicate protection and idempotency', async () => {
    h = createTestHarness('001234');
    const sess = await h.login('001234');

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

    const exportRes = await h.req('/api/v1/transfer/export', {
      method: 'POST',
      cookie: sess.cookie,
      csrf: sess.csrf,
      body: { listIds: [listId] },
    });
    expect(exportRes.status).toBe(200);
    const { document } = (await exportRes.json()) as any;
    expect(document.format).toBe('listcub');
    expect(document.lists[0].name).toBe('Groceries');

    const valRes = await h.req('/api/v1/transfer/import/validate', {
      method: 'POST',
      cookie: sess.cookie,
      csrf: sess.csrf,
      rawBody: JSON.stringify(document),
    });
    expect(valRes.status).toBe(200);
    expect(((await valRes.json()) as any).lists[0].duplicateName).toBe(true);

    // Import without rename rejected (409)
    expect(
      (
        await h.req('/api/v1/transfer/import', {
          method: 'POST',
          cookie: sess.cookie,
          csrf: sess.csrf,
          body: { jobKey: 'job-0001', listIndex: 0, document },
        })
      ).status,
    ).toBe(409);

    // Import with new name succeeds & retry is idempotent
    const imp1 = await h.req('/api/v1/transfer/import', {
      method: 'POST',
      cookie: sess.cookie,
      csrf: sess.csrf,
      body: { jobKey: 'job-0001', listIndex: 0, overrideName: 'Groceries Copy', document },
    });
    expect(imp1.status).toBe(201);

    const imp2 = await h.req('/api/v1/transfer/import', {
      method: 'POST',
      cookie: sess.cookie,
      csrf: sess.csrf,
      body: { jobKey: 'job-0001', listIndex: 0, overrideName: 'Groceries Copy', document },
    });
    expect(imp2.status).toBe(200);
    expect(((await imp2.json()) as any).status).toBe('already_imported');
  });

  it('POST /lists/:id/sync applies creates/updates/deletes/order atomically and enforces optimistic revision, and Finish Shopping clears untouched items', async () => {
    h = createTestHarness('001234');
    const sess = await h.login('001234');

    const { id: listId } = (await (
      await h.req('/api/v1/lists', {
        method: 'POST',
        cookie: sess.cookie,
        csrf: sess.csrf,
        body: { name: 'Manual Sync List', retentionDays: 14 },
      })
    ).json()) as any;

    // Initial sync: create 2 items in one batch
    const sync1 = await h.req(`/api/v1/lists/${listId}/sync`, {
      method: 'POST',
      cookie: sess.cookie,
      csrf: sess.csrf,
      body: {
        expectedRevision: 1,
        creates: [
          { id: 'itm_a', name: 'Apples', quantity: '3', unit: 'kg', bought: '0', checked: false, unavailable: false },
          { id: 'itm_b', name: 'Bread', quantity: null, unit: null, bought: null, checked: false, unavailable: false },
        ],
        updates: [],
        deletes: [],
        order: ['itm_a', 'itm_b'],
      },
    });
    expect(sync1.status).toBe(200);
    const snap1 = (await sync1.json()) as any;
    expect(snap1.revision).toBe(2);
    expect(snap1.items).toHaveLength(2);

    // Stale expectedRevision returns 409 ITEM_CHANGED
    const staleSync = await h.req(`/api/v1/lists/${listId}/sync`, {
      method: 'POST',
      cookie: sess.cookie,
      csrf: sess.csrf,
      body: { expectedRevision: 1, creates: [], updates: [], deletes: ['itm_b'] },
    });
    expect(staleSync.status).toBe(409);

    // Update Apples + delete Bread + create Cheese in one sync batch
    const sync2 = await h.req(`/api/v1/lists/${listId}/sync`, {
      method: 'POST',
      cookie: sess.cookie,
      csrf: sess.csrf,
      body: {
        expectedRevision: 2,
        creates: [
          { id: 'itm_c', name: 'Cheese', quantity: null, unit: null, bought: null, checked: false, unavailable: true },
        ],
        updates: [
          { id: 'itm_a', name: 'Green Apples', quantity: '3', unit: 'kg', bought: '1', checked: false, unavailable: false },
        ],
        deletes: ['itm_b'],
        order: ['itm_c', 'itm_a'],
      },
    });
    expect(sync2.status).toBe(200);
    const snap2 = (await sync2.json()) as any;
    expect(snap2.revision).toBe(3);
    expect(snap2.items.map((i: any) => i.name)).toEqual(['Cheese', 'Green Apples']);

    // Finish shopping with untouched/partial non-unavailable items clears them and keeps unavailable Cheese
    const preview = (await (
      await h.req(`/api/v1/lists/${listId}/finish-preview`, { cookie: sess.cookie })
    ).json()) as any;
    expect(preview.hasChanges).toBe(true);
    expect(preview.removeCount).toBe(1);
    expect(preview.keepCount).toBe(1);
    expect(preview.unavailableCount).toBe(1);

    const fin1 = await h.req(`/api/v1/lists/${listId}/finish`, {
      method: 'POST',
      cookie: sess.cookie,
      csrf: sess.csrf,
      body: { expectedRevision: snap2.revision, round: snap2.round },
    });
    expect(fin1.status).toBe(200);

    const snap3 = (await (await h.req(`/api/v1/lists/${listId}`, { cookie: sess.cookie })).json()) as any;
    expect(snap3.items.map((i: any) => i.name)).toEqual(['Cheese']);
    expect(snap3.items[0].unavailable).toBe(false);

    // Finish shopping on a list with ONLY untouched items clears everything
    const fin2 = await h.req(`/api/v1/lists/${listId}/finish`, {
      method: 'POST',
      cookie: sess.cookie,
      csrf: sess.csrf,
      body: { expectedRevision: snap3.revision, round: snap3.round, clearUnavailable: true },
    });
    expect(fin2.status).toBe(200);
    const snap4 = (await (await h.req(`/api/v1/lists/${listId}`, { cookie: sess.cookie })).json()) as any;
    expect(snap4.items).toHaveLength(0);
  });

  it('Voice note audio items: validates magic bytes, enforces 60s cap, supports PUT/GET/DELETE & untitled protection', async () => {
    h = createTestHarness('001234');
    const sess = await h.login('001234');

    const { id: listId } = (await (
      await h.req('/api/v1/lists', {
        method: 'POST',
        cookie: sess.cookie,
        csrf: sess.csrf,
        body: { name: 'Voice List', retentionDays: 14 },
      })
    ).json()) as any;

    // Create an untitled item via /sync (matching local-first audio creation flow)
    const syncRes = await h.req(`/api/v1/lists/${listId}/sync`, {
      method: 'POST',
      cookie: sess.cookie,
      csrf: sess.csrf,
      body: {
        expectedRevision: 1,
        creates: [
          {
            id: 'itm_voice1',
            name: 'Untitled item',
            isUntitled: true,
            note: null,
            quantity: null,
            unit: null,
            bought: null,
            checked: false,
            unavailable: false,
          },
        ],
        updates: [],
        deletes: [],
      },
    });
    expect(syncRes.status).toBe(200);

    // Reject invalid audio bytes (415)
    const badAudio = encoder.encode('not-valid-audio-data-at-all');
    expect(
      (
        await h.req(`/api/v1/lists/${listId}/items/itm_voice1/audio`, {
          method: 'PUT',
          cookie: sess.cookie,
          csrf: sess.csrf,
          rawBody: badAudio,
        })
      ).status,
    ).toBe(415);

    // Upload valid MP4 audio with duration > 60s -> server clamps duration to 60000ms
    const fakeMp4 = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20, 1, 2, 3, 4]);
    const putRes = await h.req(`/api/v1/lists/${listId}/items/itm_voice1/audio`, {
      method: 'PUT',
      cookie: sess.cookie,
      csrf: sess.csrf,
      headers: { 'X-Audio-Duration-Ms': '75000' },
      rawBody: fakeMp4,
    });
    expect(putRes.status).toBe(200);
    const putJson = (await putRes.json()) as any;
    expect(putJson.mime).toBe('audio/mp4');
    expect(putJson.audioDurationMs).toBe(60000);

    // GET /lists/:id returns hasAudio=true, audioDurationMs=60000, isUntitled=true
    const snap = (await (await h.req(`/api/v1/lists/${listId}`, { cookie: sess.cookie })).json()) as any;
    expect(snap.items[0]).toMatchObject({
      id: 'itm_voice1',
      name: 'Untitled item',
      isUntitled: true,
      hasAudio: true,
      audioRevision: 1,
      audioDurationMs: 60000,
    });

    // GET /audio streams back exact bytes with audio/mp4 content-type
    const getAudio = await h.req(`/api/v1/lists/${listId}/items/itm_voice1/audio`, {
      cookie: sess.cookie,
    });
    expect(getAudio.status).toBe(200);
    expect(getAudio.headers.get('content-type')).toBe('audio/mp4');
    const gotBytes = new Uint8Array(await getAudio.arrayBuffer());
    expect(gotBytes).toEqual(fakeMp4);

    // Cannot delete sole audio on an untitled item (409)
    expect(
      (
        await h.req(`/api/v1/lists/${listId}/items/itm_voice1/audio`, {
          method: 'DELETE',
          cookie: sess.cookie,
          csrf: sess.csrf,
        })
      ).status,
    ).toBe(409);

    // Deleting the item cascades audio removal
    expect(
      (
        await h.req(`/api/v1/lists/${listId}/items/itm_voice1`, {
          method: 'DELETE',
          cookie: sess.cookie,
          csrf: sess.csrf,
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await h.req(`/api/v1/lists/${listId}/items/itm_voice1/audio`, {
          cookie: sess.cookie,
        })
      ).status,
    ).toBe(404);
  });
});
