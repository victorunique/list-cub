import { test, expect, type Page } from '@playwright/test';

const SETUP_TOKEN = 'e2e-local-setup-token-1234567890abcdef';
const FAMILY_PASS = '001234';
const ADMIN_PASS = 'admin-secret-passcode-123456';

async function ensureInitialisedAndLoggedIn(page: Page) {
  await page.goto('/');
  // Wait for either Setup Wizard, Unlock Screen, or Ready Shell
  await page.waitForSelector('h1, [data-testid="sync-status-btn"]', { timeout: 15_000 });

  const isSetup = await page.locator('h1', { hasText: 'Set up ListCub' }).isVisible().catch(() => false);
  if (isSetup) {
    // Step 1: Setup Token
    await page.fill('input[placeholder="Paste one-time setup token"]', SETUP_TOKEN);
    await page.click('button:has-text("Continue")');
    // Step 2: Family Passcode (leading zeros!)
    await page.fill('input[placeholder="6 digits or 6–12 letters & numbers"]', FAMILY_PASS);
    await page.fill('input[placeholder="Enter family passcode again"]', FAMILY_PASS);
    await page.click('button:has-text("Continue")');
    // Step 3: Admin Passcode
    await page.fill('input[placeholder="At least 12 characters"]', ADMIN_PASS);
    await page.fill('input[placeholder="Enter admin passcode again"]', ADMIN_PASS);
    await page.click('button:has-text("Continue")');
    // Step 4: Save Recovery Code
    const recCode = await page.getByTestId('recovery-code-display').textContent();
    expect(recCode?.trim().length).toBeGreaterThan(20);
    await page.locator('input[type="checkbox"]').check();
    await page.click('button:has-text("Complete setup")');
    await page.getByTestId('unlock-passcode-input').waitFor({ state: 'visible' });
  }

  const isLocked = await page.getByTestId('unlock-passcode-input').isVisible().catch(() => false);
  if (isLocked) {
    await page.getByTestId('unlock-passcode-input').fill(FAMILY_PASS);
    await page.getByTestId('unlock-submit-btn').click();
    await page.getByTestId('sync-status-btn').waitFor({ state: 'visible', timeout: 15_000 });
  }
  // Wait for initial directory load to finish so either a list or the empty state is stable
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
  test('Full shopping lifecycle: setup/login, batch add, partial purchase + unavailable, Undo, Finish Shopping, Private PIN & no overflow', async ({
    page,
    browserName: _browserName,
  }, testInfo) => {
    await ensureInitialisedAndLoggedIn(page);

    // Check zero horizontal overflow on current viewport (Desktop/Tablet/Mobile/320px)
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

    // 2. Batch add items including Chinese + English + quantity/unit parsing (AC-09)
    await page.getByTestId('quick-add-input').fill('3 bottles of milk, 12 eggs，500g beef\nBread');
    await page.getByTestId('quick-add-btn').click();
    await page.getByTestId('batch-preview-modal').waitFor({ state: 'visible' });
    await page.getByTestId('confirm-batch-add-btn').click();

    await expect(page.getByTestId('to-buy-group')).toContainText('milk');
    await expect(page.getByTestId('to-buy-group')).toContainText('eggs');
    await expect(page.getByTestId('to-buy-group')).toContainText('beef');
    await expect(page.getByTestId('to-buy-group')).toContainText('Bread');

    // Verify no horizontal overflow after items render
    const overflowWithItems = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1,
    );
    expect(overflowWithItems).toBe(false);

    // 3. Partial purchase milk: 2 / 3 + mark rest unavailable (AC-13)
    const milkRow = page.locator('[data-testid^="item-row-"]', { hasText: 'milk' });
    await milkRow.locator('[data-testid^="qty-btn-"]').click();
    await page.getByTestId('quantity-modal').waitFor({ state: 'visible' });
    await page.getByTestId('bought-qty-input').fill('2');
    await page.getByTestId('rest-unavailable-checkbox').check();
    await page.getByTestId('update-qty-submit').click();

    await expect(milkRow).toContainText('2 / 3');
    await expect(milkRow).toContainText('1 left');
    await expect(milkRow).toContainText('Unavailable');

    // 4. Tick milk to complete -> Undo restores 2/3 & Unavailable (AC-13)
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

    // Purchased section expands and shows 2 items
    await page.getByTestId('purchased-toggle-btn').click();
    await expect(page.getByTestId('purchased-group')).toContainText('eggs');
    await expect(page.getByTestId('purchased-group')).toContainText('Bread');

    // 6. Finish shopping -> eggs & Bread removed, milk stays with 1 bottle left & unavailable cleared (AC-15)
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

    // 7. Create a private list with PIN & verify directory shows only "Private list" (AC-06, AC-08)
    if (testInfo.project.name === 'desktop') {
      await openNewListModal(page);
      await page.getByTestId('new-list-name-input').fill('Secret Birthday Gifts');
      await page.getByTestId('new-list-private-checkbox').check();
      await page.getByTestId('new-list-pin-input').fill('654321');
      await page.getByTestId('new-list-pin-confirm').fill('654321');
      await page.getByTestId('create-list-submit').click();
      await expect(page.getByTestId('active-list-title')).toHaveText('Secret Birthday Gifts');

      // Sidebar must display ONLY "Private list", never the secret name
      await expect(page.locator('aside')).toContainText('Private list');
      await expect(page.locator('aside')).not.toContainText('Secret Birthday Gifts');

      // Document title must never leak private list name
      expect(await page.title()).toBe('ListCub');

      // Switching to ordinary list immediately locks private list; clicking back prompts PIN
      await page.locator('aside button', { hasText: listName }).click();
      await expect(page.getByTestId('active-list-title')).toHaveText(listName);
      await page.locator('aside button', { hasText: 'Private list' }).first().click();
      await page.getByTestId('private-unlock-modal').waitFor({ state: 'visible' });
      await page.getByTestId('private-pin-input').fill('654321');
      await page.getByTestId('private-unlock-submit').click();
      await expect(page.getByTestId('active-list-title')).toHaveText('Secret Birthday Gifts');
    }

    // 8. Offline shopping on ordinary list & automatic reconnect sync (AC-19)
    if (testInfo.project.name === 'mobile') {
      await page.context().setOffline(true);
      await page.getByTestId('offline-banner').waitFor({ state: 'visible' });

      const beefRow = page.locator('[data-testid^="item-row-"]', { hasText: 'beef' });
      await beefRow.locator('[data-testid^="tick-"]').click();
      await expect(page.getByTestId('sync-status-btn')).toContainText('Offline');

      // Reconnect -> pending change syncs automatically
      await page.context().setOffline(false);
      await expect(page.getByTestId('sync-status-btn')).toContainText('Synced', { timeout: 15_000 });
    }
  });
});
