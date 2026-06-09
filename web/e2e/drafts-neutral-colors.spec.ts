import { test, expect } from '@playwright/test';

const TOKEN = process.env.MORPH_TOKEN || 'test-token';

// Banned colored values from the previous (colorful) Drafts tab
const BANNED = [
  'rgb(129, 140, 248)',    // #818cf8 indigo (format)
  'rgb(251, 191, 36)',     // #fbbf24 amber (goal)
  'rgb(34, 197, 94)',      // #22c55e green (approve)
  'rgb(239, 68, 68)',      // #ef4444 red (reject)
  'rgba(99, 102, 241, 0.15)',
  'rgba(251, 191, 36, 0.15)',
  'rgba(34, 197, 94, 0.15)',
  'rgba(239, 68, 68, 0.15)',
];

test.describe('Drafts tab — neutral colors', () => {
  test('format/goal pills + Approve/Reject buttons render with no chromatic colors', async ({ page }) => {
    page.on('console', m => console.log(`[browser:${m.type()}]`, m.text()));
    page.on('pageerror', e => console.log('[pageerror]', e.message));

    await page.goto('/');
    await page.evaluate((t) => localStorage.setItem('morph-auth', t), TOKEN);
    await page.reload();
    await page.waitForTimeout(6000);

    // Click Drafts tab
    const draftsTab = page.locator('button', { hasText: /^Drafts$/ }).first();
    await expect(draftsTab).toBeVisible({ timeout: 8000 });
    await draftsTab.click();
    await page.waitForTimeout(3000);

    await page.screenshot({ path: '/tmp/drafts-1-tab-clicked.png', fullPage: true });

    // Find Approve + Reject buttons (their existence == drafts loaded)
    const approveBtn = page.locator('button', { hasText: /^Approve$/ }).first();
    const rejectBtn = page.locator('button', { hasText: /^Reject$/ }).first();
    await expect(approveBtn).toBeVisible({ timeout: 8000 });
    await expect(rejectBtn).toBeVisible({ timeout: 2000 });

    // Probe computed styles of pills + buttons
    const colors = await page.evaluate(() => {
      // Pills sit in the card above the Approve/Reject row
      const approve = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Approve');
      const reject = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Reject');
      const card = approve?.closest('div[style*="border"]')?.parentElement || approve?.closest('div');
      // The pill row is the first child of the card containing both spans
      const pillRow = card?.querySelector('div');
      const pillSpans = pillRow ? Array.from(pillRow.querySelectorAll('span')) : [];

      const sample = (el: Element | null | undefined) => {
        if (!el) return null;
        const cs = getComputedStyle(el as Element);
        return {
          text: (el as HTMLElement).innerText?.trim().slice(0, 30) || '',
          color: cs.color,
          backgroundColor: cs.backgroundColor,
          borderColor: cs.borderColor,
        };
      };

      return {
        formatPill: sample(pillSpans[0]),
        goalPill: sample(pillSpans[1]),
        approveBtn: sample(approve),
        rejectBtn: sample(reject),
        approveText: approve?.textContent?.trim() || '',
        rejectText: reject?.textContent?.trim() || '',
        cardOuterHTML: (card as HTMLElement)?.outerHTML?.slice(0, 1500) || '',
      };
    });

    console.log('[test] computed colors:', JSON.stringify(colors, null, 2));

    await page.screenshot({ path: '/tmp/drafts-2-styles-captured.png', fullPage: true });

    const probes = [colors.formatPill, colors.goalPill, colors.approveBtn, colors.rejectBtn];
    const violations: string[] = [];
    for (const p of probes) {
      if (!p) continue;
      for (const banned of BANNED) {
        if (p.color === banned || p.backgroundColor === banned) {
          violations.push(`${p.text}: color=${p.color} bg=${p.backgroundColor} hit banned ${banned}`);
        }
      }
    }
    console.log(`[test] color violations: ${violations.length}`);
    if (violations.length) violations.forEach(v => console.log('  - ' + v));

    // Verdict
    const neutral = violations.length === 0
      && !!colors.approveBtn && !!colors.rejectBtn;
    console.log(`[test] DRAFTS NEUTRAL ${neutral ? 'PASS' : 'FAIL'}`);
    expect(neutral, `Drafts tab still has chromatic colors. Violations: ${JSON.stringify(violations)}`).toBe(true);
  });
});
