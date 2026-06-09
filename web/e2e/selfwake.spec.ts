import { test, expect } from '@playwright/test';

// Config → Self-Wake: nerve + helm orchestrators, each a DIRECT number input +
// "hours" unit (no selector). This is a CLOSED-LOOP test — saving must not just
// update UI state, it must WRITE TO THE BACKEND: the POST runs
// nerve/selfwake_config.py which persists cycle_interval_s to
// <instance>/state/selfwake_config.json, the exact file each orchestrator's
// loop_wrapper re-reads every iteration (nerve: get_interval("nerve"); helm:
// loop_wrapper reads its own state/selfwake_config.json — fixed 2026-06-01).
// We prove persistence by reading GET /v2/system/selfwake back (server truth,
// not React state) and asserting it reflects the saved value, for BOTH instances.
// Also asserts the cosmetic re-order: Sessions now sits BELOW Self-Wake.
const TOKEN = process.env.MORPH_TOKEN || 'test-token';

// Read the server-side truth for an instance (the value the loop will read).
const backendSeconds = (page: any, inst: string) =>
  page.evaluate(async ({ inst, t }: { inst: string; t: string }) => {
    const r = await fetch('/v2/system/selfwake', { headers: { Authorization: `Bearer ${t}` } });
    const d = await r.json();
    return d?.orchestrators?.[inst]?.selfwake_interval_s ?? null;
  }, { inst, t: TOKEN });

test.describe('Config → Self-Wake (closed loop, both orchestrators)', () => {
  test('save writes through to the backend (not just UI) for nerve AND helm + Sessions is below Self-Wake', async ({ page }) => {
    page.on('pageerror', (e) => console.log('[pageerror]', e.message));
    await page.addInitScript((t) => localStorage.setItem('morph-auth', t as string), TOKEN);
    await page.goto('/');
    await page.waitForTimeout(1200);
    await page.locator('button', { hasText: /^Config$/ }).first().click();

    await expect(page.getByText('Self-Wake', { exact: true })).toBeVisible();
    expect(await page.getByText(/heartbeat/i).count()).toBe(0);

    // nerve + helm both present, each a number input (NOT a <select>) + "hours".
    for (const inst of ['nerve', 'helm']) {
      const input = page.locator(`[data-orch-input="${inst}"]`);
      await expect(input).toBeVisible();
      expect(await input.evaluate((el) => el.tagName.toLowerCase())).toBe('input');
      expect(await input.evaluate((el) => (el as HTMLInputElement).type)).toBe('number');
      await expect(page.locator(`[data-orch="${inst}"]`).getByText('hours', { exact: true })).toBeVisible();
    }
    expect(await page.locator('[data-orch="nerve"] select, [data-orch="helm"] select').count()).toBe(0);

    // ── CLOSED LOOP: for each instance, save a distinct value → assert the BACKEND
    //    (GET /v2/system/selfwake, server truth) reflects it → restore the original ──
    // fill then confirm the value stuck — a save on another instance triggers a
    // load() that re-seeds ALL drafts from the server (correct product behavior),
    // which can clobber an in-flight fill; re-fill until it holds.
    const fillStable = async (input: any, value: string) => {
      for (let i = 0; i < 5; i++) {
        await input.fill(value);
        await page.waitForTimeout(250);
        if ((await input.inputValue()) === value) return;
      }
      await expect(input).toHaveValue(value);
    };

    for (const inst of ['nerve', 'helm']) {
      await page.waitForTimeout(600); // let any prior save's load()/reseed settle
      const orig = await backendSeconds(page, inst); // the loop's current source-of-truth
      console.log(`[test] ${inst} original backend seconds:`, orig);

      // Pick a distinct, in-range target (server clamps [120,3600]). 1800s = 0.5h.
      const targetSec = orig === 1800 ? 900 : 1800;
      const targetH = +(targetSec / 3600).toFixed(3); // 0.5 or 0.25

      const input = page.locator(`[data-orch-input="${inst}"]`);
      await input.scrollIntoViewIfNeeded();
      await fillStable(input, String(targetH));
      await page.locator(`[data-orch-save="${inst}"]`).click();

      // (1) UI re-reads the server after save and shows the new cadence.
      await expect.poll(async () => (await page.locator(`[data-orch-current="${inst}"]`).textContent())?.trim(), { timeout: 10000 })
        .toContain(`every ${targetH}h`);

      // (2) THE REAL PROOF — the backend file the loop reads now holds targetSec.
      await expect.poll(async () => await backendSeconds(page, inst), { timeout: 10000 }).toBe(targetSec);
      console.log(`[test] ${inst} backend now ${targetSec}s — written through ✅`);

      // Restore the ORIGINAL cadence so the live orchestrator is left unchanged.
      if (orig && orig !== targetSec) {
        const origH = +(orig / 3600).toFixed(3);
        await fillStable(input, String(origH));
        await page.locator(`[data-orch-save="${inst}"]`).click();
        await expect.poll(async () => await backendSeconds(page, inst), { timeout: 10000 }).toBe(orig);
        console.log(`[test] ${inst} restored to ${orig}s`);
      }
    }

    // ── Layout: Sessions section sits BELOW Self-Wake (cosmetic re-order) ──
    const selfwakeY = await page.getByText('Self-Wake', { exact: true }).evaluate((el) => el.getBoundingClientRect().top + window.scrollY);
    const sessions = page.locator('[data-testid="sessions-section"]');
    await sessions.scrollIntoViewIfNeeded();
    const sessionsY = await sessions.evaluate((el) => el.getBoundingClientRect().top + window.scrollY);
    console.log('[test] Self-Wake y:', selfwakeY, '| Sessions y:', sessionsY);
    expect(sessionsY).toBeGreaterThan(selfwakeY); // Sessions is below Self-Wake

    await page.screenshot({ path: '/tmp/selfwake-closed-loop.png', fullPage: true });
    console.log('[test] Self-Wake closed loop (nerve+helm) + Sessions-below-Self-Wake ✅');
  });

  // User repro 2026-06-01: typing 12 (hours) "did nothing — still showed 1 hour".
  // Root cause was NOT the frontend input chain (it captures + persists fine) but
  // the backend ceiling: MAX was 3600s (1h), so 12h (43200s) silently clamped back
  // to 1h and the UI re-seeded to the clamped value. This proves a multi-hour
  // cadence is honored end-to-end: UI shows 12h AND the loop's source file = 43200s.
  test('setting 12 hours is honored (not silently clamped to 1h)', async ({ page }) => {
    page.on('pageerror', (e) => console.log('[pageerror]', e.message));
    await page.addInitScript((t) => localStorage.setItem('morph-auth', t as string), TOKEN);
    await page.goto('/');
    await page.waitForTimeout(1200);
    await page.locator('button', { hasText: /^Config$/ }).first().click();
    await expect(page.getByText('Self-Wake', { exact: true })).toBeVisible();

    const inst = 'nerve';
    const input = page.locator(`[data-orch-input="${inst}"]`);
    await input.scrollIntoViewIfNeeded();
    const orig = await backendSeconds(page, inst);
    console.log('[test] original backend seconds:', orig);

    // Type 12 hours → save.
    await input.fill('12');
    await expect(input).toHaveValue('12'); // frontend DID capture the input
    await page.locator(`[data-orch-save="${inst}"]`).click();

    // (1) Display reflects 12h (NOT snapped back to 1h).
    await expect.poll(async () => (await page.locator(`[data-orch-current="${inst}"]`).textContent())?.trim(), { timeout: 10000 })
      .toContain('every 12h');
    // (2) The loop's source-of-truth file holds 43200s — the real closed loop.
    await expect.poll(async () => await backendSeconds(page, inst), { timeout: 10000 }).toBe(12 * 3600);
    console.log('[test] 12h persisted as 43200s — multi-hour cadence honored ✅');

    // Restore the original cadence so the live orchestrator is left unchanged.
    if (orig && orig !== 12 * 3600) {
      await input.fill(String(+(orig / 3600).toFixed(3)));
      await page.locator(`[data-orch-save="${inst}"]`).click();
      await expect.poll(async () => await backendSeconds(page, inst), { timeout: 10000 }).toBe(orig);
      console.log('[test] restored to', orig, 's');
    }
    await page.screenshot({ path: '/tmp/selfwake-12h.png', fullPage: true });
  });
});
