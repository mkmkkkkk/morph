import { test, expect } from '@playwright/test';

/**
 * Asks tab (2026-05-29) — phone-answer surface for Nerve's blocking
 * user-asks. Reads pending from nerve/state/user_asks.json via /v1/asks;
 * Reply writes the answer + flips status=done, Nerve gets [ASK RESOLVED].
 *
 * Plan: nerve/plans/morph-user-ask-integration-260526.md
 */

const URL = process.env.MORPH_URL || 'http://localhost:3001';
const TOKEN = process.env.MORPH_TOKEN || 'test-token';

test.use({ extraHTTPHeaders: { Authorization: `Bearer ${TOKEN}` } });

test('API: GET /v1/asks returns pending shape', async ({ request }) => {
  const res = await request.get(`${URL}/v1/asks`);
  expect(res.status()).toBe(200);
  const body = await res.json();
  expect(Array.isArray(body.asks)).toBe(true);
  for (const a of body.asks) {
    expect(a).toHaveProperty('id');
    expect(a).toHaveProperty('title');
    expect(a).toHaveProperty('tag');
    expect(a).toHaveProperty('ts_created');
  }
});

test('API: reply validation — 404 unknown id, 400 empty answer', async ({ request }) => {
  const r404 = await request.post(`${URL}/v1/asks/__nope__/reply`, {
    headers: { 'Content-Type': 'application/json' }, data: { answer: 'x' },
  });
  expect(r404.status()).toBe(404);

  // Pull a real pending id (if any) to exercise the empty-answer guard
  // without mutating it.
  const list = await (await request.get(`${URL}/v1/asks`)).json();
  const id = list.asks?.[0]?.id;
  if (id) {
    const r400 = await request.post(`${URL}/v1/asks/${id}/reply`, {
      headers: { 'Content-Type': 'application/json' }, data: { answer: '  ' },
    });
    expect(r400.status()).toBe(400);
  }
});

test('UI: Asks tab renders a card per pending ask with textarea + Reply', async ({ page }) => {
  await page.goto(URL);
  await page.evaluate((t) => localStorage.setItem('morph-auth', t), TOKEN);
  await page.reload();

  // Tab bar button labelled "Asks"
  const asksTab = page.getByRole('button', { name: 'Asks' });
  await expect(asksTab).toBeVisible({ timeout: 15000 });
  await asksTab.click();

  const tab = page.locator('[data-tab="asks"]');
  await expect(tab).toBeVisible();

  // Either cards render, or the empty-state shows — both are valid; assert
  // the structure matches whatever /v1/asks returned.
  const expected = (await (await page.request.get(`${URL}/v1/asks`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  })).json()).asks as any[];

  if (expected.length === 0) {
    await expect(tab.getByText('No pending asks')).toBeVisible();
    return;
  }

  const cards = tab.locator('[data-status="pending"]');
  await expect(cards).toHaveCount(expected.length, { timeout: 10000 });
  // First card has the answer textarea + a Reply button.
  const first = cards.first();
  await expect(first.locator('textarea[data-field="answer"]')).toBeVisible();
  await expect(first.locator('button[data-action="reply"]')).toBeVisible();
  // Reply is disabled until the user types something.
  await expect(first.locator('button[data-action="reply"]')).toBeDisabled();
  await first.locator('textarea[data-field="answer"]').fill('verify-only, not submitting');
  await expect(first.locator('button[data-action="reply"]')).toBeEnabled();
});
