// Diagnostic: measure computed font-size per markdown-block kind on iPhone 14.
// Hypothesis: iOS Safari `-webkit-text-size-adjust: auto` (the default) is
// inflating fonts in narrow blocks (table cells with nowrap, list items)
// while leaving wider paragraph blocks alone — producing the user-reported
// "字号忽大忽小".
//
// This spec injects a fixture <div> mirroring App.tsx's monoOuter + the
// real <MarkdownTable> output, and reads getComputedStyle().fontSize for
// each block. We do it twice:
//   PASS 1 — natural state of the loaded morph page (whatever CSS is live).
//   PASS 2 — same fixture but with `-webkit-text-size-adjust: 100%`
//            forced on <html> at injection time, so we can prove the fix
//            collapses the variance.
// If the live page already includes the fix, both passes will match.
// Either way the test fails when fontSize variance across "should-be-same"
// blocks exceeds a small tolerance.

import { test, expect } from '@playwright/test';

const URL = 'http://localhost:3001';
const TOKEN = 'test-token';

test.use({
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  deviceScaleFactor: 3,
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
  extraHTTPHeaders: { 'x-morph-token': TOKEN },
});

const FIXTURE_BUILDER_JS = `
(function () {
  const host = document.createElement('div');
  host.id = 'font-jump-fixture';
  host.style.cssText = [
    'position:fixed','top:60px','left:0','right:0','z-index:99999',
    'padding:12px','background:#111','color:#eee',
    'max-width:100vw','box-sizing:border-box',
    'font-family:Menlo, monospace','font-size:14px','line-height:20px',
  ].join(';');

  const mk = (label, html) => {
    const w = document.createElement('div');
    w.style.cssText = 'margin-bottom:10px;max-width:100%';
    const h = document.createElement('div');
    h.textContent = label;
    h.style.cssText = 'color:#888;font-size:11px;margin-bottom:3px;font-family:system-ui';
    const body = document.createElement('div');
    body.dataset.kind = label;
    // Mirror monoOuter for non-table blocks
    body.style.cssText = 'font-family:Menlo, monospace;font-size:14px;line-height:20px;overflow:hidden;max-width:100%';
    body.innerHTML = html;
    w.append(h, body);
    return w;
  };

  // Paragraph (wide, plain prose)
  const para = mk('para', '<span data-probe="para">This is a wide paragraph that should NOT trigger iOS text auto-inflate. It contains enough characters to take multiple lines on a 390px viewport so iOS sees it as primary content and leaves the rendered size alone.</span>');

  // Heading (markdown rendered as plain text on this app; uses parent font size)
  const heading = mk('heading', '<span data-probe="heading"># A heading line that uses the same monoOuter base styling as a paragraph.</span>');

  // List items — short narrow rows
  const list = mk('list',
    '<div data-probe="list-item">- short item one</div>' +
    '<div data-probe="list-item">- short item two</div>' +
    '<div data-probe="list-item">- short item three</div>'
  );

  // Inline code
  const inlineCode = mk('inline-code',
    '<span data-probe="inline-code-host">prose with <code data-probe="inline-code" style="background:rgba(255,255,255,0.08);border-radius:3px;padding:1px 4px;font-size:0.9em">monospace</code> inside.</span>'
  );

  // Table — mirrors r5 <MarkdownTable> structure + r5-polish CSS
  const table = mk('table', '');
  const tableBody = table.querySelector('div[data-kind="table"]');
  const cont = document.createElement('div');
  cont.style.cssText = 'overflow-x:auto;max-width:100%;margin:6px 12px;-webkit-overflow-scrolling:touch';
  const tbl = document.createElement('table');
  tbl.style.cssText = 'border-collapse:collapse;font-family:inherit;font-size:13px;line-height:18px;min-width:max-content';
  const headerCells = ['ID', 'name', 'region', 'mrr', 'platform', 'status'];
  const rows = [
    ['1', 'Domer', 'global', '12000', 'polymarket', 'live'],
    ['2', 'Prexpect', 'global', '9800', 'polymarket', 'live'],
    ['3', 'LemonCash', 'LATAM', '80000', 'argentina', 'scaled'],
  ];
  const thead = document.createElement('thead');
  const trh = document.createElement('tr');
  for (const h of headerCells) {
    const th = document.createElement('th');
    th.textContent = h;
    th.dataset.probe = 'table-th';
    th.style.cssText = 'padding:7px 11px;border-bottom:3px solid #aaa;font-weight:600;background:rgba(255,255,255,0.03);white-space:nowrap;text-align:left';
    trh.appendChild(th);
  }
  thead.appendChild(trh);
  tbl.appendChild(thead);
  const tbody = document.createElement('tbody');
  for (const r of rows) {
    const tr = document.createElement('tr');
    for (const cell of r) {
      const td = document.createElement('td');
      td.textContent = cell;
      td.dataset.probe = 'table-td';
      td.style.cssText = 'padding:7px 11px;border-bottom:1px solid #666;white-space:nowrap;text-align:left';
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  tbl.appendChild(tbody);
  cont.appendChild(tbl);
  tableBody.appendChild(cont);

  host.append(para, heading, list, inlineCode, table);
  document.body.appendChild(host);
  host.getBoundingClientRect();
})();
`;

async function measure(page: any) {
  return await page.evaluate(() => {
    const out: Record<string, number[]> = {};
    const nodes = document.querySelectorAll('[data-probe]');
    nodes.forEach((n: any) => {
      const k = n.dataset.probe;
      const cs = window.getComputedStyle(n);
      const fs = parseFloat(cs.fontSize);
      (out[k] ||= []).push(fs);
    });
    // Also capture html computed text-size-adjust
    const htmlCs = window.getComputedStyle(document.documentElement);
    return {
      sizes: out,
      htmlTextSizeAdjust: (htmlCs as any).webkitTextSizeAdjust || (htmlCs as any).textSizeAdjust || 'unset',
    };
  });
}

test('font-jump: measure font-size per markdown-block kind on iPhone 14 (live page CSS)', async ({ page }) => {
  test.setTimeout(60000);
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.evaluate((t) => localStorage.setItem('morph-auth', t), TOKEN);
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(1200);
  await page.addScriptTag({ content: FIXTURE_BUILDER_JS });
  await page.waitForTimeout(300);

  const m = await measure(page);
  console.log('FONT_JUMP_LIVE=' + JSON.stringify(m, null, 2));

  await page.screenshot({ path: '/tmp/morph-font-jump-live.png', fullPage: false });

  // For each block-kind, all instances should be the same size (variance ≤ 0.5px).
  for (const [kind, arr] of Object.entries(m.sizes)) {
    const min = Math.min(...arr);
    const max = Math.max(...arr);
    expect(max - min, `${kind}: intra-kind variance ${arr.join(',')}`).toBeLessThanOrEqual(0.5);
  }
});

test('font-jump: force text-size-adjust:100% removes inter-block drift', async ({ page }) => {
  test.setTimeout(60000);
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.evaluate((t) => localStorage.setItem('morph-auth', t), TOKEN);
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(1200);
  await page.addStyleTag({
    content: `html, body { -webkit-text-size-adjust: 100% !important; text-size-adjust: 100% !important; }`,
  });
  await page.addScriptTag({ content: FIXTURE_BUILDER_JS });
  await page.waitForTimeout(300);

  const m = await measure(page);
  console.log('FONT_JUMP_FORCED=' + JSON.stringify(m, null, 2));

  await page.screenshot({ path: '/tmp/morph-font-jump-forced.png', fullPage: false });

  // Block-kinds that share a base font-size (14px monoOuter) should match
  // exactly across kinds — para / heading / list-item all ride monoOuter.
  const sizes = m.sizes;
  if (sizes['para'] && sizes['heading'] && sizes['list-item']) {
    const baseGroup = [...sizes['para'], ...sizes['heading'], ...sizes['list-item']];
    const min = Math.min(...baseGroup);
    const max = Math.max(...baseGroup);
    expect(max - min, `monoOuter group should be uniform: ${baseGroup.join(',')}`).toBeLessThanOrEqual(0.5);
  }
  // Table cells (13px declared) should also be uniform across rows/cols.
  if (sizes['table-td']) {
    const min = Math.min(...sizes['table-td']);
    const max = Math.max(...sizes['table-td']);
    expect(max - min, `table-td uniform: ${sizes['table-td'].join(',')}`).toBeLessThanOrEqual(0.5);
  }
});
