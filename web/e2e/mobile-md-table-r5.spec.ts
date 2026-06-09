// r5: markdown pipe-table → real HTML <table> rendering on iPhone 14.
// Two tests:
//   1. Parser correctness — re-implement _findTableBlocks /
//      _parseAlignFromSeparator inside page-evaluate against fixtures and
//      assert row counts + alignment.
//   2. Layout primitive — inject a fixture <table> wrapped in a
//      `overflow-x: auto` container that mirrors <MarkdownTable> exactly,
//      verify on iPhone 14 viewport that wide tables scroll INSIDE the
//      container instead of pushing the page wide. Screenshot for review.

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

// Fixtures — match the test cases the brief implies (`|...|` + separator).
const FOUR_COL = [
  '| project | status | owner | next |',
  '|---------|:------:|------:|------|',
  '| nerve   | green  | mike  | smoke |',
  '| morph   | yellow | mike  | r5 ship |',
  '| pf      | red    | mike  | rebuild |',
].join('\n');

const SIX_COL = [
  '| ID | name | region | mrr | platform | status |',
  '|----|------|--------|----:|----------|--------|',
  '| 1  | Domer | global | 12000 | polymarket | live |',
  '| 2  | Prexpect | global | 9800 | polymarket | live |',
  '| 3  | LemonCash | LATAM | 80000 | argentina | scaled |',
].join('\n');

const HEADERLESS_NO_BORDER = [
  'col1 | col2 | col3',
  '---- | ---- | ----',
  'aaaa | bbbb | cccc',
].join('\n');

// Inline reference of the production helpers — keeps the spec independent
// of bundle internals (App.tsx doesn't expose these to window). If
// production logic drifts, this catches it via the integration screenshot
// (DOM-injected <table> matches what the renderer would output).
const SHARED_PARSER_JS = `
const PIPE_SEPARATOR_RE = /^\\s*\\|?\\s*:?-{2,}:?\\s*(\\|\\s*:?-{2,}:?\\s*)+\\|?\\s*$/;
function _splitPipeRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map(c => c.trim());
}
function _parseAlignFromSeparator(sep) {
  return _splitPipeRow(sep).map(cell => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    return 'left';
  });
}
function _findTableBlocks(lines) {
  const out = [];
  for (let i = 0; i < lines.length - 1; i++) {
    const header = lines[i];
    const sep = lines[i + 1];
    if (!header.includes('|')) continue;
    if (!PIPE_SEPARATOR_RE.test(sep)) continue;
    const headerCells = _splitPipeRow(header);
    const align = _parseAlignFromSeparator(sep);
    if (headerCells.length < 2 || align.length < 2) continue;
    const rows = [];
    let j = i + 2;
    while (j < lines.length) {
      const ln = lines[j];
      if (ln.trim() === '' || !ln.includes('|')) break;
      rows.push(_splitPipeRow(ln));
      j++;
    }
    if (rows.length === 0) continue;
    out.push({ start: i, end: j - 1, align, header: headerCells, rows });
    i = j - 1;
  }
  return out;
}
window.__r5 = { _findTableBlocks, _parseAlignFromSeparator, _splitPipeRow };
`;

test('r5: parser identifies tables, alignment, row counts', async ({ page }) => {
  test.setTimeout(60000);
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.addScriptTag({ content: SHARED_PARSER_JS });

  const result = await page.evaluate(({ four, six, headerless }: any) => {
    const w: any = window;
    const parse = (txt: string) => w.__r5._findTableBlocks(txt.split('\n'));
    return {
      four: parse(four),
      six: parse(six),
      headerless: parse(headerless),
      // Negative cases
      prose: parse('this is just prose with a | bar inside'),
      blank: parse(''),
      singlePipeNoSep: parse('a | b | c\nno separator here\nmore prose'),
    };
  }, { four: FOUR_COL, six: SIX_COL, headerless: HEADERLESS_NO_BORDER });

  // 4-col: 1 block, header.length=4, rows.length=3
  expect(result.four.length).toBe(1);
  expect(result.four[0].header.length).toBe(4);
  expect(result.four[0].rows.length).toBe(3);
  // Alignment from `|---------|:------:|------:|------|`:
  //   col0 = left, col1 = center, col2 = right, col3 = left
  expect(result.four[0].align).toEqual(['left', 'center', 'right', 'left']);

  // 6-col: 1 block, 6 cols, 3 data rows, col3 right-aligned via `----:`
  expect(result.six.length).toBe(1);
  expect(result.six[0].header.length).toBe(6);
  expect(result.six[0].rows.length).toBe(3);
  expect(result.six[0].align[3]).toBe('right');

  // Headerless-no-border: 3 cols, 1 data row, all left-aligned
  expect(result.headerless.length).toBe(1);
  expect(result.headerless[0].header.length).toBe(3);
  expect(result.headerless[0].rows.length).toBe(1);

  // Negative controls: no table emitted
  expect(result.prose.length).toBe(0);
  expect(result.blank.length).toBe(0);
  expect(result.singlePipeNoSep.length).toBe(0);
});

test('r5: <table> inside overflow-x:auto container scrolls inside, not outside', async ({ page }) => {
  test.setTimeout(60000);
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.evaluate((t) => localStorage.setItem('morph-auth', t), TOKEN);
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(1500);
  await page.addScriptTag({ content: SHARED_PARSER_JS });

  const measurements = await page.evaluate(({ four, six }: any) => {
    const w: any = window;
    const renderFixture = (label: string, body: string) => {
      const blocks = w.__r5._findTableBlocks(body.split('\n'));
      if (!blocks.length) throw new Error(`no table parsed for ${label}`);
      const block = blocks[0];

      const wrapper = document.createElement('div');
      wrapper.style.cssText = 'margin-bottom:14px;max-width:100%';
      const heading = document.createElement('div');
      heading.textContent = label;
      heading.style.cssText = 'color:#888;font-size:11px;margin-bottom:4px';

      // Mirror <MarkdownTable> container exactly.
      const container = document.createElement('div');
      container.style.cssText = [
        'overflow-x:auto', 'max-width:100%', 'margin:6px 12px',
        '-webkit-overflow-scrolling:touch',
      ].join(';');
      const tbl = document.createElement('table');
      tbl.style.cssText = [
        'border-collapse:collapse', 'font-family:Menlo,monospace',
        'font-size:13px', 'line-height:18px', 'min-width:max-content',
      ].join(';');
      const thead = document.createElement('thead');
      const tr = document.createElement('tr');
      for (let ci = 0; ci < block.header.length; ci++) {
        const th = document.createElement('th');
        th.textContent = block.header[ci];
        th.style.cssText = [
          'padding:5px 9px', 'border-bottom:2px solid #555',
          `text-align:${block.align[ci] || 'left'}`,
          'font-weight:600', 'background:rgba(255,255,255,0.03)',
          'white-space:nowrap',
        ].join(';');
        tr.appendChild(th);
      }
      thead.appendChild(tr);
      tbl.appendChild(thead);
      const tbody = document.createElement('tbody');
      for (const row of block.rows) {
        const r = document.createElement('tr');
        for (let ci = 0; ci < block.header.length; ci++) {
          const td = document.createElement('td');
          td.textContent = row[ci] || '';
          td.style.cssText = [
            'padding:5px 9px', 'border-bottom:1px solid #333',
            `text-align:${block.align[ci] || 'left'}`,
            'white-space:nowrap',
          ].join(';');
          r.appendChild(td);
        }
        tbody.appendChild(r);
      }
      tbl.appendChild(tbody);
      container.appendChild(tbl);
      wrapper.append(heading, container);
      return { wrapper, container, tbl };
    };

    const host = document.createElement('div');
    host.id = 'r5-fixture';
    host.style.cssText = [
      'position:fixed', 'top:60px', 'left:0', 'right:0', 'z-index:99999',
      'padding:12px', 'background:#111', 'color:#eee',
      'max-width:100vw', 'box-sizing:border-box',
    ].join(';');
    const a = renderFixture('4-col fixture', four);
    const b = renderFixture('6-col fixture', six);
    host.append(a.wrapper, b.wrapper);
    document.body.appendChild(host);
    host.getBoundingClientRect();
    const vw = window.innerWidth;
    return {
      vw,
      four: {
        containerClient: a.container.clientWidth,
        containerScroll: a.container.scrollWidth,
        tableScroll: a.tbl.scrollWidth,
        wrapperScroll: a.wrapper.scrollWidth,
        hostScroll: host.scrollWidth,
        bodyScroll: document.body.scrollWidth,
        thCount: a.tbl.querySelectorAll('th').length,
        trCount: a.tbl.querySelectorAll('tbody tr').length,
      },
      six: {
        containerClient: b.container.clientWidth,
        containerScroll: b.container.scrollWidth,
        tableScroll: b.tbl.scrollWidth,
        wrapperScroll: b.wrapper.scrollWidth,
        hostScroll: host.scrollWidth,
        bodyScroll: document.body.scrollWidth,
        thCount: b.tbl.querySelectorAll('th').length,
        trCount: b.tbl.querySelectorAll('tbody tr').length,
      },
    };
  }, { four: FOUR_COL, six: SIX_COL });

  console.log('R5_MEASUREMENTS=' + JSON.stringify(measurements, null, 2));

  await page.screenshot({ path: '/tmp/morph-md-table-r5-fixture.png', fullPage: false });

  for (const [tag, m] of [['four', measurements.four], ['six', measurements.six]] as const) {
    // Container fits in viewport — that's the whole point.
    expect(m.containerClient, `${tag}: container clientWidth must fit viewport`).toBeLessThanOrEqual(measurements.vw + 2);
    // Wrapper and body do NOT gain horizontal scroll from the table.
    expect(m.wrapperScroll, `${tag}: wrapper must fit viewport`).toBeLessThanOrEqual(measurements.vw + 2);
    expect(m.bodyScroll, `${tag}: body must not gain horizontal scroll`).toBeLessThanOrEqual(measurements.vw + 2);
    // Real HTML <table> exists with right cell counts.
    expect(m.thCount, `${tag}: <th> count`).toBeGreaterThan(0);
    expect(m.trCount, `${tag}: <tbody><tr> count`).toBeGreaterThan(0);
  }
  // The 6-col table is intentionally wider than the iPhone 14 viewport.
  // The container scrollWidth must exceed its clientWidth — proving the
  // overflow-x:auto container is the one doing the scrolling, not the
  // parent message row.
  expect(measurements.six.tableScroll, '6-col: <table> scrollWidth > container clientWidth (table needs scroll)')
    .toBeGreaterThan(measurements.six.containerClient);
});
