import { test, expect } from '@playwright/test';

/**
 * 2026-05-29 — two approval-card fixes:
 *  ① blog drafts render a blog-styled HTML preview (default) with a
 *     Source toggle, instead of showing raw HTML source.
 *  ② Reject uses an inline, mobile-friendly reason box (not window.prompt); the
 *     typed reason is sent to the relay (→ content_pm rejected_reason).
 *
 * /v1 routes are stubbed so the card contents are deterministic.
 */

const URL = process.env.MORPH_URL || 'http://localhost:3001';
const TOKEN = process.env.MORPH_TOKEN || 'test-token';

const BLOG_BODY = '<p><strong>Hello</strong> world — rendered, not raw. 这是中文双语测试段落。</p><div class="section-divider"></div><p>Second paragraph with <code>inline_code()</code> and a <a href="https://x.com">link</a>.</p>';

const BLOG_DRAFT = { id: 'test_blog', channel: 'blog', title: 'Test Blog Post', body: BLOG_BODY, submitted_at: '2026-05-29', approval_required: true, tags: [] };
const X_DRAFT = { id: 'test_x', channel: 'x', title: 'Test tweet', body: 'just a plain tweet body, no html', submitted_at: '2026-05-29', tags: [] };

async function boot(page: any) {
  await page.route('**/v1/drafts', (r: any) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ drafts: [BLOG_DRAFT, X_DRAFT] }) }));
  await page.route('**/v1/schedule', (r: any) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ scheduled: [] }) }));
  await page.route('**/v1/posted', (r: any) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ posted: [] }) }));
  await page.goto(URL);
  await page.evaluate((t: string) => localStorage.setItem('morph-auth', t), TOKEN);
  await page.reload();
  const draftsBtn = page.getByRole('button', { name: 'Drafts' });
  await expect(draftsBtn).toBeVisible({ timeout: 20000 });
  // Cold load pulls many real tty-preloads and React may not have attached the
  // tab handler yet — an early click can be lost. Retry the click until the
  // stubbed cards render.
  const firstCard = page.locator('[data-tab="drafts"] [data-item-id]').first();
  for (let i = 0; i < 5; i++) {
    await draftsBtn.click();
    try { await expect(firstCard).toBeVisible({ timeout: 6000 }); return; }
    catch { await page.waitForTimeout(800); }
  }
  await expect(firstCard).toBeVisible({ timeout: 6000 }); // final attempt → real error
}

test('① blog draft renders a preview iframe (default) with a Source toggle', async ({ page }) => {
  await boot(page);
  const card = page.locator('[data-item-id="test_blog"]');
  await expect(card).toBeVisible({ timeout: 10000 });

  // Default mode: rendered preview iframe present, carrying the HTML body.
  const iframe = card.locator('iframe[data-field="blog-preview"]');
  await expect(iframe).toBeVisible();
  await expect(iframe).toHaveAttribute('srcdoc', /Hello.*rendered, not raw/s);
  await expect(iframe).toHaveAttribute('srcdoc', /这是中文双语测试段落/s); // bilingual content rendered

  // The rendered DOM inside the (sandboxed) iframe shows formatted text, not tags.
  const article = page.frameLocator('iframe[data-field="blog-preview"]').locator('article');
  await expect(article).toContainText('rendered, not raw');
  await expect(article.locator('strong')).toContainText('Hello');
  // Source pre is hidden while rendered.
  await expect(card.locator('pre[data-field="body"]')).toBeHidden();

  // Toggle to Source → raw HTML visible, iframe gone.
  await card.locator('button[data-mode="source"]').click();
  const pre = card.locator('pre[data-field="body"]');
  await expect(pre).toBeVisible();
  await expect(pre).toContainText('<strong>Hello</strong>');
  await expect(card.locator('iframe[data-field="blog-preview"]')).toHaveCount(0);
});

test('① non-blog draft still shows plain <pre> body (no iframe)', async ({ page }) => {
  await boot(page);
  const card = page.locator('[data-item-id="test_x"]');
  await expect(card).toBeVisible();
  await expect(card.locator('pre[data-field="body"]')).toBeVisible();
  await expect(card.locator('pre[data-field="body"]')).toContainText('plain tweet body');
  await expect(card.locator('iframe[data-field="blog-preview"]')).toHaveCount(0);
});

test('② Reject opens an inline reason box and sends the typed reason', async ({ page }) => {
  await boot(page);
  let rejectBody: any = null;
  await page.route('**/v1/drafts/test_blog/reject', (route: any) => {
    rejectBody = route.request().postDataJSON();
    route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });

  const card = page.locator('[data-item-id="test_blog"]');
  await expect(card).toBeVisible();
  // No browser prompt() should ever fire (old behavior). Fail loudly if it does.
  page.on('dialog', d => { throw new Error(`unexpected dialog: ${d.message()}`); });

  await card.locator('button[data-action="reject"]').click();
  const box = card.locator('[data-reject-box]');
  await expect(box).toBeVisible();
  const textarea = box.locator('textarea[data-field="reject-reason"]');
  await expect(textarea).toBeVisible();
  // Submit disabled until a reason is typed.
  await expect(box.locator('button[data-action="reject-submit"]')).toBeDisabled();

  const reason = 'too AI — scrub the em-dashes, tighten the open';
  await textarea.fill(reason);
  await expect(box.locator('button[data-action="reject-submit"]')).toBeEnabled();
  await box.locator('button[data-action="reject-submit"]').click();

  await expect.poll(() => rejectBody?.reason, { timeout: 5000 }).toBe(reason);
  // Card is optimistically removed after reject.
  await expect(card).toHaveCount(0);
});

test('② Reject can be cancelled (card stays, no request)', async ({ page }) => {
  await boot(page);
  let rejectCalls = 0;
  await page.route('**/v1/drafts/test_blog/reject', (route: any) => { rejectCalls++; route.fulfill({ contentType: 'application/json', body: '{"ok":true}' }); });
  const card = page.locator('[data-item-id="test_blog"]');
  await card.locator('button[data-action="reject"]').click();
  await expect(card.locator('[data-reject-box]')).toBeVisible();
  await card.locator('button[data-action="reject-cancel"]').click();
  await expect(card.locator('[data-reject-box]')).toHaveCount(0);
  await expect(card.locator('button[data-action="approve"]')).toBeVisible();
  await page.waitForTimeout(300);
  expect(rejectCalls).toBe(0);
});
