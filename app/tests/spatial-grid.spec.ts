import { test, expect } from '@playwright/test';

test.describe('Spatial Grid', () => {
  test('renders pane list and panes are clickable', async ({ page }) => {
    // Navigate to app
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    // Wait for the app to render — look for "Terminal Panes" or "Loading panes"
    // SpatialGrid or InlinePaneList should appear
    const gridOrList = page.locator('text=/Terminal Panes|Loading panes|No panes/');
    await gridOrList.first().waitFor({ timeout: 10000 });

    // Screenshot initial state
    await page.screenshot({ path: '/tmp/morph-grid-initial.png' });

    // Wait for panes to load (not "Loading panes")
    await page.waitForFunction(() => {
      const body = document.body.innerText;
      return body.includes('Terminal Panes') || body.includes('Claude') || body.includes('ttys');
    }, null, { timeout: 15000 });

    await page.screenshot({ path: '/tmp/morph-grid-loaded.png' });

    // Find all clickable elements that look like panes
    // In SpatialGrid: TouchableOpacity with paneLabel text
    // In InlinePaneList: TouchableOpacity with "Claude — s000" etc.
    const allText = await page.locator('body').innerText();
    console.log('Page text:', allText.slice(0, 500));

    // Look for Claude panes specifically (routable)
    const claudePanes = page.locator('[role="button"]').filter({ hasText: /Claude|claude/ });
    const claudeCount = await claudePanes.count();
    console.log(`Found ${claudeCount} Claude pane buttons`);

    // Also check for any clickable element with tty reference
    const ttyElements = page.locator('[role="button"]');
    const ttyCount = await ttyElements.count();
    console.log(`Found ${ttyCount} total buttons`);

    // List all buttons and their text
    for (let i = 0; i < ttyCount; i++) {
      const btn = ttyElements.nth(i);
      const text = await btn.innerText().catch(() => '(no text)');
      const disabled = await btn.getAttribute('aria-disabled');
      const box = await btn.boundingBox();
      console.log(`Button ${i}: "${text.trim().slice(0, 60)}" disabled=${disabled} box=${JSON.stringify(box)}`);
    }

    // Try clicking a Claude pane
    if (claudeCount > 0) {
      const firstClaude = claudePanes.first();
      const box = await firstClaude.boundingBox();
      console.log('Clicking first Claude pane, box:', JSON.stringify(box));

      // Check if it's actually clickable
      const isVisible = await firstClaude.isVisible();
      const isEnabled = await firstClaude.isEnabled();
      console.log(`Visible: ${isVisible}, Enabled: ${isEnabled}`);

      await firstClaude.click({ force: true });
      await page.waitForTimeout(1000);
      await page.screenshot({ path: '/tmp/morph-grid-after-click.png' });

      // Check if we transitioned to chat view
      const afterText = await page.locator('body').innerText();
      console.log('After click text:', afterText.slice(0, 300));

      // Should see "< Grid" back button or chat interface
      const hasBackButton = afterText.includes('Grid');
      const hasTerminalPanes = afterText.includes('Terminal Panes');
      console.log(`After click: hasBackButton=${hasBackButton}, stillShowingGrid=${hasTerminalPanes}`);
    } else {
      // No Claude buttons found — check raw HTML structure
      const html = await page.locator('body').innerHTML();
      console.log('Raw HTML (first 2000):', html.slice(0, 2000));

      // Try clicking any pane-like element
      const anyPane = page.locator('[data-testid]').first();
      if (await anyPane.count() > 0) {
        console.log('Found data-testid elements');
      }

      // Check for disabled/opacity issues
      const allDivs = page.locator('div[role="button"], div[tabindex]');
      const divCount = await allDivs.count();
      console.log(`Found ${divCount} interactive divs`);
    }
  });

  test('pane click triggers navigation to chat', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    // Wait for content
    await page.waitForFunction(() => {
      return document.body.innerText.length > 10;
    }, null, { timeout: 10000 });

    // Screenshot
    await page.screenshot({ path: '/tmp/morph-test2-initial.png' });

    // Try direct approach: click on any element containing "Claude"
    const claudeText = page.locator('text=Claude').first();
    if (await claudeText.isVisible({ timeout: 5000 }).catch(() => false)) {
      // Find the clickable parent
      const parent = claudeText.locator('xpath=ancestor::*[@role="button"]').first();
      if (await parent.count() > 0) {
        console.log('Found button parent of Claude text');
        await parent.click();
      } else {
        console.log('No button parent — clicking text directly');
        await claudeText.click();
      }
      await page.waitForTimeout(1000);
      await page.screenshot({ path: '/tmp/morph-test2-after.png' });
    } else {
      console.log('No "Claude" text visible on page');
      const bodyText = await page.locator('body').innerText();
      console.log('Body:', bodyText.slice(0, 500));
    }
  });
});
