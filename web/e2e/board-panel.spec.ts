import { test, expect } from '@playwright/test';

// Acceptance for the Nerve Board panel that replaces the resume button entry in
// the session view. Drives a TTY session (id `tty:*` → onRawKey defined → the
// board entry button renders) restored straight from sessionStorage, so the
// test needs no live agent — only the relay's /v2/claude/board endpoint, which
// serves a 1:1 mirror of `nerve board export`.
const TOKEN = process.env.MORPH_TOKEN || 'test-token';

test.describe('Nerve Board panel replaces resume entry', () => {
  test('renders real board rows · resume entry gone · no flash on refresh', async ({ page }) => {
    page.on('console', (m) => console.log(`[browser:${m.type()}]`, m.text()));
    page.on('pageerror', (e) => console.log('[pageerror]', e.message));

    // Mount SessionTerminal directly with a TTY session (board entry shows for raw sessions).
    await page.addInitScript((t) => {
      localStorage.setItem('morph-auth', t as string);
      sessionStorage.setItem(
        'morph-selected-session',
        JSON.stringify({ id: 'tty:boardtest', display: 'Board Test' })
      );
    }, TOKEN);

    await page.goto('/');
    await page.waitForSelector('[data-testid="session-terminal-root"]', { timeout: 15000 });

    // ── Verdict 1: the old `resume` entry is GONE ──
    const resumeButtons = await page.locator('button', { hasText: /^resume$/ }).count();
    console.log('[test] resume buttons found:', resumeButtons);
    expect(resumeButtons).toBe(0);

    // ── board entry exists in its place ──
    const boardBtn = page.locator('[data-testid="board-entry-btn"]');
    await expect(boardBtn).toHaveCount(1);
    await boardBtn.click();

    // ── Verdict 2: panel opens and renders REAL rows from `nerve board export` ──
    await page.waitForSelector('[data-testid="board-panel"]', { timeout: 5000 });
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="board-row"]').length > 0,
      { timeout: 10000 }
    );
    const rowCount = await page.locator('[data-testid="board-row"]').count();
    console.log('[test] board rows:', rowCount);
    expect(rowCount).toBeGreaterThan(0);

    // Rows must be REAL (ids match live project rows). `morph` is always present.
    const ids = await page
      .locator('[data-testid="board-row"]')
      .evaluateAll((els) => els.map((e) => e.getAttribute('data-row-id')));
    console.log('[test] row ids sample:', ids.slice(0, 10));
    expect(ids).toContain('morph');

    await page.screenshot({ path: '/tmp/board-panel.png', fullPage: true });

    // ── Verdict 3: NO FLASH across a full poll cycle (4s refetchInterval) ──
    // The first row's DOM node must SURVIVE a refetch (in-place update via
    // keepPreviousData + structural sharing — never remounted/detached), the
    // loading spinner must never reappear mid-refresh, and the list must never
    // blank. Any of those failing = the "卡片突然全没又突然出来" flash regression.
    const firstRow = await page.locator('[data-testid="board-row"]').first().elementHandle();
    expect(firstRow).not.toBeNull();

    let sawLoading = false;
    let sawEmpty = false;
    const watch = setInterval(async () => {
      const loadingN = await page.locator('[data-testid="board-loading"]').count().catch(() => 0);
      const rowN = await page.locator('[data-testid="board-row"]').count().catch(() => 1);
      if (loadingN > 0) sawLoading = true;
      if (rowN === 0) sawEmpty = true;
    }, 250);
    await page.waitForTimeout(5000); // > one 4s poll cycle
    clearInterval(watch);

    const stillConnected = await firstRow!.evaluate((el) => el.isConnected).catch(() => false);
    console.log('[test] first row still connected:', stillConnected, '| sawLoading:', sawLoading, '| sawEmpty:', sawEmpty);
    expect(stillConnected).toBe(true); // not remounted → no flash
    expect(sawLoading).toBe(false);    // spinner never reappeared on refresh
    expect(sawEmpty).toBe(false);      // list never blanked

    const rowCountAfter = await page.locator('[data-testid="board-row"]').count();
    expect(rowCountAfter).toBeGreaterThan(0);
  });
});
