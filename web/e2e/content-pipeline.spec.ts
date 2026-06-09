import { test, expect } from '@playwright/test';
import { execFileSync } from 'child_process';
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'fs';
import { join } from 'path';

const TOKEN = process.env.MORPH_TOKEN || 'test-token';
const NERVE_DIR = process.env.NERVE_DIR || '';
const QUEUE_PATH = join(NERVE_DIR, 'state/content_queue.json');

// Each run gets a unique source path so add() doesn't dup-block
const RUN_ID = Date.now();
const TEST_SRC = `/tmp/morph-e2e-content-${RUN_ID}.md`;
const TEST_TITLE = `E2E test draft ${RUN_ID}`;

function loginAndGoToTab(page: any, tab: 'drafts' | 'schedule' | 'posted') {
  return page.locator('button', { hasText: new RegExp(`^${tab[0].toUpperCase() + tab.slice(1)}$`) }).first().click();
}

function readQueueItem(id: string): any | null {
  const data = JSON.parse(readFileSync(QUEUE_PATH, 'utf-8'));
  return (data.items || []).find((i: any) => i.id === id) || null;
}

test.describe('Content pipeline: Drafts → Schedule → Posted', () => {
  test.beforeAll(() => {
    // Seed test draft via content_pm.py add
    writeFileSync(TEST_SRC,
      `# ${TEST_TITLE}\n\nE2E mock draft body for run ${RUN_ID}. Distinct enough to avoid Jaccard dup block.\n\nUnique tokens: morph-e2e-pipeline-${RUN_ID} approval-flow scheduled posted dry-run.\n`);
    const out = execFileSync('python3', [
      join(NERVE_DIR, 'content_pm.py'), 'add', TEST_SRC,
      '--channel', 'x_post', '--title', TEST_TITLE, '--force-pov', '--force-dup',
    ], { encoding: 'utf-8' });
    console.log('[seed]', out.trim());
  });

  test('full flow with 3 screenshots', async ({ page }) => {
    page.on('console', m => console.log(`[browser:${m.type()}]`, m.text()));
    page.on('pageerror', e => console.log('[pageerror]', e.message));

    // ─── Step 1: Drafts tab shows the new item ───
    await page.goto('/');
    await page.evaluate((t) => localStorage.setItem('morph-auth', t), TOKEN);
    await page.reload();
    await page.waitForTimeout(5000);

    await loginAndGoToTab(page, 'drafts');
    await page.waitForTimeout(2000);
    // Find our test item by title text
    const draftCard = page.locator(`div[data-item-id]`).filter({ hasText: TEST_TITLE }).first();
    await expect(draftCard, 'test draft must appear in Drafts tab').toBeVisible({ timeout: 10000 });
    const testItemId = await draftCard.getAttribute('data-item-id');
    console.log('[test] test item id =', testItemId);
    expect(testItemId).toBeTruthy();

    await page.screenshot({ path: '/tmp/pipeline-1-drafts.png', fullPage: true });
    console.log('[test] screenshot 1: /tmp/pipeline-1-drafts.png');

    // ─── Step 2: Approve → moves to Schedule tab ───
    await draftCard.locator('button[data-action="approve"]').click();
    await page.waitForTimeout(2500);

    // Verify queue state directly
    const afterApprove = readQueueItem(testItemId!);
    console.log('[test] queue item after approve:', JSON.stringify({ status: afterApprove?.status, scheduled_for: afterApprove?.scheduled_for }));
    expect(afterApprove?.status, 'status should transition to scheduled').toBe('scheduled');
    expect(afterApprove?.scheduled_for, 'scheduled_for should be set').toBeTruthy();

    // Click Schedule tab
    await loginAndGoToTab(page, 'schedule');
    await page.waitForTimeout(2500);
    const scheduleCard = page.locator(`div[data-tab="schedule"] div[data-item-id="${testItemId}"]`).first();
    await expect(scheduleCard, 'item must appear in Schedule tab').toBeVisible({ timeout: 8000 });

    await page.screenshot({ path: '/tmp/pipeline-2-schedule.png', fullPage: true });
    console.log('[test] screenshot 2: /tmp/pipeline-2-schedule.png');

    // ─── Step 3: Dry-run publish → moves to Posted tab with tweet_url ───
    const pubOut = execFileSync('python3', [
      join(NERVE_DIR, 'post_tweet.py'), testItemId!,
    ], { encoding: 'utf-8' });
    console.log('[publish]', pubOut.trim());

    const afterPublish = readQueueItem(testItemId!);
    console.log('[test] queue item after publish:', JSON.stringify({
      status: afterPublish?.status,
      tweet_url: afterPublish?.tweet_url,
      published_at: afterPublish?.published_at,
    }));
    expect(afterPublish?.status).toBe('published');
    expect(afterPublish?.tweet_url, 'tweet_url should start with test://').toMatch(/^test:\/\//);

    // Click Posted tab + force refresh
    await loginAndGoToTab(page, 'posted');
    await page.waitForTimeout(2500);
    // Refresh button to bypass interval cache
    await page.locator('div[data-tab="posted"] button', { hasText: /^Refresh$/ }).first().click().catch(() => {});
    await page.waitForTimeout(2500);

    const postedCard = page.locator(`div[data-tab="posted"] div[data-item-id="${testItemId}"]`).first();
    await expect(postedCard, 'item must appear in Posted tab').toBeVisible({ timeout: 12000 });

    const tweetUrlEl = postedCard.locator('a[data-tweet-url]').first();
    const tweetUrl = await tweetUrlEl.getAttribute('data-tweet-url');
    console.log('[test] rendered tweet_url:', tweetUrl);
    expect(tweetUrl, 'rendered tweet_url must be test://').toMatch(/^test:\/\//);

    await page.screenshot({ path: '/tmp/pipeline-3-posted.png', fullPage: true });
    console.log('[test] screenshot 3: /tmp/pipeline-3-posted.png');

    console.log('[test] PIPELINE PASS — drafts → schedule → posted with tweet_url=test://');
  });
});
