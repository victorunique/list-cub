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

test.describe('ListCub E2E Responsive & Core Shopping Flows', () => {
  test('Full shopping lifecycle: direct ACCESS_PASSCODE unlock, batch add, partial purchase + unavailable, Undo, Finish Shopping, direct Settings, offline sync & no overflow', async ({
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

    // 2. Batch add items including Chinese + English + quantity/unit parsing
    await page.getByTestId('quick-add-input').fill('3 bottles of milk, 12 eggs，500g beef\nBread');
    await page.getByTestId('quick-add-btn').click();
    await page.getByTestId('batch-preview-modal').waitFor({ state: 'visible' });
    await page.getByTestId('confirm-batch-add-btn').click();

    await expect(page.getByTestId('to-buy-group')).toContainText('milk');
    await expect(page.getByTestId('to-buy-group')).toContainText('eggs');
    await expect(page.getByTestId('to-buy-group')).toContainText('beef');
    await expect(page.getByTestId('to-buy-group')).toContainText('Bread');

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

    // 5. Tick eggs and Bread to complete
    const eggsRow = page.locator('[data-testid^="item-row-"]', { hasText: 'eggs' });
    await eggsRow.locator('[data-testid^="tick-"]').click();
    const breadRow = page.locator('[data-testid^="item-row-"]', { hasText: 'Bread' });
    await breadRow.locator('[data-testid^="tick-"]').click();

    await page.getByTestId('purchased-toggle-btn').click();
    await expect(page.getByTestId('purchased-group')).toContainText('eggs');
    await expect(page.getByTestId('purchased-group')).toContainText('Bread');

    // 6. Finish shopping -> eggs & Bread removed, milk stays with 1 bottle left & unavailable cleared
    await page.getByTestId('finish-shopping-btn').click();
    await page.getByTestId('finish-modal').waitFor({ state: 'visible' });
    await expect(page.getByTestId('finish-modal')).toContainText('2 bought');
    await expect(page.getByTestId('finish-modal')).toContainText('2 remaining');
    await page.getByTestId('confirm-finish-btn').click();

    await expect(page.getByTestId('to-buy-group')).toContainText('milk');
    await expect(page.getByTestId('to-buy-group')).toContainText('1 bottle');
    await expect(page.getByTestId('to-buy-group')).not.toContainText('Unavailable');
    await expect(page.getByTestId('to-buy-group')).not.toContainText('eggs');
    await expect(page.getByTestId('to-buy-group')).not.toContainText('Bread');

    // 7. Desktop: verify simplified single-role Settings, Sign out -> immediate Sign in without reload,
    //    and automatic 403 stale-CSRF recovery (simulating ACCESS_PASSCODE rotation in an iOS PWA)
    if (testInfo.project.name === 'desktop') {
      await page.getByTestId('settings-btn').click();
      await page.getByTestId('settings-modal').waitFor({ state: 'visible' });
      await expect(page.getByTestId('export-lists-btn')).toBeVisible();
      await expect(page.getByTestId('import-lists-btn')).toBeVisible();
      await page.getByTestId('sign-out-btn').click();
      await page.getByTestId('unlock-passcode-input').waitFor({ state: 'visible' });

      // Simulate ACCESS_PASSCODE rotation while sitting on UnlockScreen: first POST returns 403 stale CSRF,
      // UnlockScreen must silently refresh /api/v1/bootstrap and retry without requiring a page reload.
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

    // 8. Mobile: Unit preset picker in EditItemModal + offline shopping & automatic reconnect sync
    if (testInfo.project.name === 'mobile') {
      const beefRow = page.locator('[data-testid^="item-row-"]', { hasText: 'beef' });
      await beefRow.locator('[data-testid^="edit-trigger-"]').click();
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
      await expect(beefRow).toContainText('pack');

      await page.context().setOffline(true);
      await page.getByTestId('offline-banner').waitFor({ state: 'visible' });

      await beefRow.locator('[data-testid^="tick-"]').click();
      await expect(page.getByTestId('sync-status-btn')).toContainText('Offline');

      await page.context().setOffline(false);
      await expect(page.getByTestId('sync-status-btn')).toContainText('Synced', { timeout: 15_000 });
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
