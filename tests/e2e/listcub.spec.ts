import { test, expect, type Page } from '@playwright/test';

const FAMILY_PASS = '001234';

async function ensureLoggedIn(page: Page) {
  await page.goto('/');
  await page.waitForSelector('[data-testid="unlock-passcode-input"], [data-testid="sync-status-btn"]', {
    timeout: 15_000,
  });

  const isLocked = await page.getByTestId('unlock-passcode-input').isVisible().catch(() => false);
  if (isLocked) {
    await page.getByTestId('unlock-passcode-input').fill(FAMILY_PASS);
    await page.getByTestId('unlock-submit-btn').click();
    await page.getByTestId('sync-status-btn').waitFor({ state: 'visible', timeout: 15_000 });
  }
  await page.waitForSelector('[data-testid="active-list-title"], [data-testid="empty-create-list-btn"]', {
    timeout: 15_000,
  });
}

async function openNewListModal(page: Page) {
  const desktopNew = page.locator('aside [data-testid="new-list-btn"]');
  if (await desktopNew.isVisible().catch(() => false)) {
    await desktopNew.click();
    return;
  }
  await page.getByTestId('mobile-lists-btn').click();
  await page.locator('[data-testid="mobile-lists-sheet"] [data-testid="new-list-btn"]').click();
}

async function triggerManualSync(page: Page) {
  await page.getByTestId('sync-status-btn').click();
  await expect(page.getByTestId('sync-status-btn')).toHaveText('Sync', { timeout: 15_000 });
}

test.describe('ListCub E2E Responsive & Core Shopping Flows', () => {
  test('Full shopping lifecycle: local-first editing, manual Sync, Finish Shopping (clear untouched + keep unavailable), Swipe-to-Delete, Conflict auto-merge & no overflow', async ({
    page,
  }, testInfo) => {
    await ensureLoggedIn(page);

    // Zero horizontal overflow on current viewport
    const hasOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1,
    );
    expect(hasOverflow).toBe(false);

    // 1. Create a fresh list scoped to this viewport project
    const listName = `Shop ${testInfo.project.name} ${Date.now().toString(36).slice(-4)}`;
    await openNewListModal(page);
    await page.getByTestId('new-list-name-input').fill(listName);
    await page.getByTestId('create-list-submit').click();
    await expect(page.getByTestId('active-list-title')).toHaveText(listName);

    // 2. Batch add items locally (no auto-sync; Sync button shows pending count)
    await page.getByTestId('quick-add-input').fill('3 bottles of milk, 12 eggs，500g beef\nBread');
    await page.getByTestId('quick-add-btn').click();
    await page.getByTestId('batch-preview-modal').waitFor({ state: 'visible' });
    await page.getByTestId('confirm-batch-add-btn').click();

    await expect(page.getByTestId('to-buy-group')).toContainText('milk');
    await expect(page.getByTestId('to-buy-group')).toContainText('eggs');
    await expect(page.getByTestId('to-buy-group')).toContainText('beef');
    await expect(page.getByTestId('to-buy-group')).toContainText('Bread');
    await expect(page.getByTestId('sync-status-btn')).toContainText('Sync (');

    const overflowWithItems = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1,
    );
    expect(overflowWithItems).toBe(false);

    // 3. Partial purchase milk: 2 / 3 + mark rest unavailable
    const milkRow = page.locator('[data-testid^="item-row-"]', { hasText: 'milk' });
    await milkRow.locator('[data-testid^="qty-btn-"]').click();
    await page.getByTestId('quantity-modal').waitFor({ state: 'visible' });
    await page.getByTestId('bought-qty-input').fill('2');
    await page.getByTestId('rest-unavailable-checkbox').check();
    await page.getByTestId('update-qty-submit').click();

    await expect(milkRow).toContainText('2 / 3');
    await expect(milkRow).toContainText('1 left');
    await expect(milkRow).toContainText('Unavailable');

    // 4. Tick milk to complete -> Undo restores 2/3 & Unavailable
    await milkRow.locator('[data-testid^="tick-"]').click();
    await page.getByTestId('undo-toast').waitFor({ state: 'visible' });
    await page.getByTestId('undo-btn').click();
    await expect(milkRow).toContainText('2 / 3');
    await expect(milkRow).toContainText('Unavailable');

    // 5. Tick eggs and Bread to complete (leave beef untouched!)
    const eggsRow = page.locator('[data-testid^="item-row-"]', { hasText: 'eggs' });
    await eggsRow.locator('[data-testid^="tick-"]').click();
    const breadRow = page.locator('[data-testid^="item-row-"]', { hasText: 'Bread' });
    await breadRow.locator('[data-testid^="tick-"]').click();

    await page.getByTestId('purchased-toggle-btn').click();
    await expect(page.getByTestId('purchased-group')).toContainText('eggs');
    await expect(page.getByTestId('purchased-group')).toContainText('Bread');

    // 6. Finish shopping -> eggs, Bread, AND untouched beef are cleared as bought;
    //    unavailable milk stays with 1 bottle left & unavailable reset
    await page.getByTestId('finish-shopping-btn').click();
    await page.getByTestId('finish-modal').waitFor({ state: 'visible' });
    await expect(page.getByTestId('finish-modal')).toContainText('3 items');
    await expect(page.getByTestId('finish-modal')).toContainText('1 item');
    await expect(page.getByTestId('finish-clear-unavailable-checkbox')).toBeVisible();
    await page.getByTestId('confirm-finish-btn').click();

    await expect(page.getByTestId('to-buy-group')).toContainText('milk');
    await expect(page.getByTestId('to-buy-group')).toContainText('1 bottle');
    await expect(page.getByTestId('to-buy-group')).not.toContainText('Unavailable');
    await expect(page.getByTestId('to-buy-group')).not.toContainText('eggs');
    await expect(page.getByTestId('to-buy-group')).not.toContainText('Bread');
    await expect(page.getByTestId('to-buy-group')).not.toContainText('beef');

    // 6b. Finish shopping when NOTHING is ticked or unavailable -> button is ENABLED and clears list!
    await page.getByTestId('finish-shopping-btn').click();
    await page.getByTestId('finish-modal').waitFor({ state: 'visible' });
    await expect(page.getByTestId('confirm-finish-btn')).toBeEnabled();
    await page.getByTestId('confirm-finish-btn').click();
    await expect(page.getByTestId('list-progress-summary')).toHaveText('Empty list');

    // Add Yogurt and manually Sync to Cloudflare D1
    await page.getByTestId('quick-add-input').fill('Yogurt');
    await page.getByTestId('quick-add-btn').click();
    await expect(page.getByTestId('to-buy-group')).toContainText('Yogurt');
    await triggerManualSync(page);

    // 7. Desktop: Conflict auto-merge (both versions kept & highlighted, deleting one clears partner)
    //    + Sign out -> immediate Sign in with 403 stale-CSRF recovery
    if (testInfo.project.name === 'desktop') {
      // Simulate another device editing Yogurt -> "Greek Yogurt" on the server
      await page.evaluate(async () => {
        const boot = (await (await fetch('/api/v1/bootstrap')).json()) as { csrfToken: string };
        const dir = (await (await fetch('/api/v1/lists')).json()) as {
          lists: Array<{ id: string; name: string }>;
        };
        const targetList = dir.lists.find((l) => l.name.startsWith('Shop desktop'));
        if (!targetList) throw new Error('Desktop list not found');
        const snap = (await (await fetch(`/api/v1/lists/${targetList.id}`)).json()) as {
          revision: number;
          items: Array<{ id: string; name: string }>;
        };
        const yogurt = snap.items.find((i) => i.name === 'Yogurt');
        if (!yogurt) throw new Error('Yogurt item not found');
        await fetch(`/api/v1/lists/${targetList.id}/sync`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': boot.csrfToken,
          },
          body: JSON.stringify({
            expectedRevision: snap.revision,
            creates: [],
            updates: [
              {
                id: yogurt.id,
                name: 'Greek Yogurt',
                note: null,
                quantity: null,
                unit: null,
                bought: null,
                checked: false,
                unavailable: false,
              },
            ],
            deletes: [],
          }),
        });
      });

      // Meanwhile, locally edit Yogurt -> "Berry Yogurt"
      const yogurtRow = page.locator('[data-testid^="item-row-"]', { hasText: 'Yogurt' });
      await yogurtRow.locator('[data-testid^="edit-trigger-"]').click();
      await page.getByTestId('edit-item-modal').waitFor({ state: 'visible' });
      await page.getByTestId('edit-item-name').fill('Berry Yogurt');
      await page.getByTestId('save-item-btn').click();
      await expect(page.getByTestId('to-buy-group')).toContainText('Berry Yogurt');

      // Click manual Sync -> auto-merge keeps BOTH versions and highlights both!
      await triggerManualSync(page);
      await expect(page.getByTestId('conflict-banner')).toBeVisible();
      await expect(page.getByTestId('to-buy-group')).toContainText('Greek Yogurt');
      await expect(page.getByTestId('to-buy-group')).toContainText('Berry Yogurt');
      await expect(page.locator('[data-testid^="conflict-badge-"]')).toHaveCount(2);

      // Delete Berry Yogurt via Edit modal -> partner Greek Yogurt conflict highlight clears!
      const berryRow = page.locator('[data-testid^="item-row-"]', { hasText: 'Berry Yogurt' });
      await berryRow.locator('[data-testid^="edit-trigger-"]').click();
      await page.getByTestId('edit-item-modal').waitFor({ state: 'visible' });
      await page.getByTestId('edit-item-modal').getByRole('button', { name: 'Delete item' }).click();
      await page.getByTestId('edit-item-modal').getByRole('button', { name: 'Delete', exact: true }).click();
      await expect(page.getByTestId('to-buy-group')).not.toContainText('Berry Yogurt');
      await expect(page.getByTestId('conflict-banner')).toHaveCount(0);
      await triggerManualSync(page);

      // Settings + Sign out + 403 stale-CSRF recovery
      await page.getByTestId('settings-btn').click();
      await page.getByTestId('settings-modal').waitFor({ state: 'visible' });
      await expect(page.getByTestId('export-lists-btn')).toBeVisible();
      await expect(page.getByTestId('import-lists-btn')).toBeVisible();
      await page.getByTestId('sign-out-btn').click();
      await page.getByTestId('unlock-passcode-input').waitFor({ state: 'visible' });

      let interceptedOnce = false;
      await page.route('**/api/v1/auth/session', async (route) => {
        if (!interceptedOnce && route.request().method() === 'POST') {
          interceptedOnce = true;
          await route.fulfill({
            status: 403,
            contentType: 'application/json',
            body: JSON.stringify({ error: { code: 'NOT_AUTHORISED' } }),
          });
          return;
        }
        await route.continue();
      });

      await page.getByTestId('unlock-passcode-input').fill(FAMILY_PASS);
      await page.getByTestId('unlock-submit-btn').click();
      await page.getByTestId('sync-status-btn').waitFor({ state: 'visible', timeout: 15_000 });
      expect(interceptedOnce).toBe(true);
      await page.unroute('**/api/v1/auth/session');
    }

    // 8. Mobile: Unit preset picker + Swipe right-to-left to reveal red Delete button + Offline local edit & manual Sync
    if (testInfo.project.name === 'mobile') {
      const yogurtRow = page.locator('[data-testid^="item-row-"]', { hasText: 'Yogurt' });
      await yogurtRow.locator('[data-testid^="edit-trigger-"]').click();
      await page.getByTestId('edit-item-modal').waitFor({ state: 'visible' });
      await expect(page.getByTestId('unit-picker-toggle')).toBeVisible();
      await page.getByTestId('unit-picker-toggle').click();
      await expect(page.getByTestId('unit-picker-grid')).toBeVisible();
      const overflowWithUnitPicker = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 1,
      );
      expect(overflowWithUnitPicker).toBe(false);
      await page.getByTestId('unit-picker-grid').getByRole('option', { name: 'pack', exact: true }).click();
      await expect(page.getByTestId('edit-item-unit')).toHaveValue('pack');
      await page.getByTestId('edit-item-modal').getByRole('button', { name: 'Save changes' }).click();

      // Add an item specifically to test swipe-to-delete with confirmation
      await page.getByTestId('quick-add-input').fill('SwipeMe');
      await page.getByTestId('quick-add-btn').click();
      const swipeRow = page.locator('[data-testid^="item-row-"]', { hasText: 'SwipeMe' });
      await expect(swipeRow).toBeVisible();

      // Simulate right-to-left touch swipe on the item content
      const content = swipeRow.locator('.swipe-row-content');
      await content.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const y = rect.top + rect.height / 2;
        const startX = rect.right - 20;
        const endX = startX - 110;
        const mkTouch = (x: number) =>
          new Touch({ identifier: 1, target: el, clientX: x, clientY: y, pageX: x, pageY: y });
        el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [mkTouch(startX)], changedTouches: [mkTouch(startX)] }));
        el.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, cancelable: true, touches: [mkTouch(endX)], changedTouches: [mkTouch(endX)] }));
        el.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [], changedTouches: [mkTouch(endX)] }));
      });

      // Row is swiped open, item is NOT deleted yet until red Delete button is tapped
      await expect(swipeRow).toHaveClass(/swipe-open/);
      await expect(swipeRow).toContainText('SwipeMe');
      const deleteBtn = swipeRow.locator('[data-testid^="swipe-delete-btn-"]');
      await deleteBtn.click();
      await expect(page.getByTestId('to-buy-group')).not.toContainText('SwipeMe');

      // Offline local editing + manual Sync after reconnect
      await page.context().setOffline(true);
      await page.getByTestId('offline-banner').waitFor({ state: 'visible' });

      await page.getByTestId('quick-add-input').fill('OfflineItem');
      await page.getByTestId('quick-add-btn').click();
      await expect(page.getByTestId('to-buy-group')).toContainText('OfflineItem');
      await expect(page.getByTestId('sync-status-btn')).toContainText('Offline');

      await page.context().setOffline(false);
      // Should NOT auto-sync; stays pending until user clicks Sync!
      await expect(page.getByTestId('sync-status-btn')).toContainText('Sync (');
      await triggerManualSync(page);

      // Voice note recording (local-first) -> inline play -> manual Sync to D1 -> reload & verify persisted
      await page.evaluate(() => {
        const fakeMp4 = new Uint8Array([
          0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20, 1, 2, 3, 4,
        ]);
        const mockStream = { getTracks: () => [{ stop: () => undefined }] };
        Object.defineProperty(navigator, 'mediaDevices', {
          configurable: true,
          value: { getUserMedia: async () => mockStream },
        });
        class MockMediaRecorder {
          state = 'inactive';
          mimeType = 'audio/mp4';
          ondataavailable: ((ev: { data: Blob }) => void) | null = null;
          onstop: (() => void) | null = null;
          onerror: (() => void) | null = null;
          static isTypeSupported(m: string) {
            return m.startsWith('audio/mp4');
          }
          start() {
            this.state = 'recording';
          }
          stop() {
            this.state = 'inactive';
            this.ondataavailable?.({ data: new Blob([fakeMp4], { type: 'audio/mp4' }) });
            this.onstop?.();
          }
        }
        (window as unknown as Record<string, unknown>).MediaRecorder = MockMediaRecorder;
        class MockAudio {
          src: string;
          onended: (() => void) | null = null;
          onerror: (() => void) | null = null;
          constructor(src: string) {
            this.src = src;
          }
          play() {
            return Promise.resolve();
          }
          pause() {
            return undefined;
          }
        }
        (window as unknown as Record<string, unknown>).Audio = MockAudio;
      });

      await page.getByTestId('quick-audio-btn').click();
      await expect(page.getByTestId('recording-bar')).toBeVisible();
      await expect(page.getByTestId('recording-bar')).toContainText('/ 1:00');
      await page.getByTestId('stop-record-btn').click();

      const timestampRe = /\d{2}:\d{2}:\d{2} \([A-Z][a-z]{2} \d{1,2}\)/;
      const voiceRow = page.locator('[data-testid^="item-row-"]', { hasText: timestampRe });
      await expect(voiceRow).toBeVisible();
      const playBtn = voiceRow.locator('[data-testid^="audio-play-btn-"]');
      await expect(playBtn).toBeVisible();
      await playBtn.click();
      await expect(playBtn).toHaveClass(/playing/);
      await playBtn.click();
      await expect(playBtn).not.toHaveClass(/playing/);

      // Sync voice note to Cloudflare D1 and verify it persists after reload
      await expect(page.getByTestId('sync-status-btn')).toContainText('Sync (');
      await triggerManualSync(page);
      await page.reload();
      await page.getByTestId('sync-status-btn').waitFor({ state: 'visible', timeout: 15_000 });
      await expect(page.locator('[data-testid^="item-row-"]', { hasText: timestampRe })).toBeVisible();
    }
  });

  test('Passcode 5-attempt lockout disables input, shows live countdown, and persists across reload', async ({
    page,
  }, testInfo) => {
    // Run lockout test only on the last project (narrow-mobile) so earlier projects are not rate-limited on 127.0.0.1
    test.skip(testInfo.project.name !== 'narrow-mobile', 'Runs once at end of suite on shared local IP');

    await page.goto('/');
    await page.getByTestId('unlock-passcode-input').waitFor({ state: 'visible', timeout: 15_000 });

    // 4 wrong attempts show remaining attempts 4, 3, 2, 1
    for (let i = 1; i <= 4; i++) {
      await page.getByTestId('unlock-passcode-input').fill('999999');
      await page.getByTestId('unlock-submit-btn').click();
      const expectedLeft = 5 - i;
      await expect(page.getByTestId('unlock-error-box')).toContainText(
        `${expectedLeft} ${expectedLeft === 1 ? 'attempt' : 'attempts'} left`,
      );
    }

    // 5th wrong attempt triggers lockout banner, disables input & button
    await page.getByTestId('unlock-passcode-input').fill('999999');
    await page.getByTestId('unlock-submit-btn').click();
    await expect(page.getByTestId('lockout-banner')).toBeVisible();
    await expect(page.getByTestId('lockout-countdown')).toContainText(':');
    await expect(page.getByTestId('unlock-passcode-input')).toBeDisabled();
    await expect(page.getByTestId('unlock-submit-btn')).toBeDisabled();

    // Reloading the page preserves server-driven lockout state
    await page.reload();
    await expect(page.getByTestId('lockout-banner')).toBeVisible();
    await expect(page.getByTestId('unlock-passcode-input')).toBeDisabled();
    await expect(page.getByTestId('unlock-submit-btn')).toBeDisabled();
  });
});
