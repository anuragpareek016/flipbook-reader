import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as pdfjsLib from '../node_modules/pdfjs-dist/legacy/build/pdf.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const SCRATCH_PARENT = '/Users/openfrontierlabs/Developer/scratch';

const PDF_PADDING = Buffer.from([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41,
  0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
  0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80,
  0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
]);

function rc4(keyBuf, dataBuf) {
  const S = new Uint8Array(256);
  for (let i = 0; i < 256; i++) S[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + S[i] + keyBuf[i % keyBuf.length]) & 0xff;
    const tmp = S[i];
    S[i] = S[j];
    S[j] = tmp;
  }
  const out = Buffer.allocUnsafe(dataBuf.length);
  let a = 0;
  let b = 0;
  for (let k = 0; k < dataBuf.length; k++) {
    a = (a + 1) & 0xff;
    b = (b + S[a]) & 0xff;
    const tmp = S[a];
    S[a] = S[b];
    S[b] = tmp;
    out[k] = dataBuf[k] ^ S[(S[a] + S[b]) & 0xff];
  }
  return out;
}

function padPdfPassword(pwd) {
  const b = Buffer.from(pwd, 'latin1');
  if (b.length >= 32) return b.subarray(0, 32);
  return Buffer.concat([b, PDF_PADDING.subarray(0, 32 - b.length)]);
}

function md5(buf) {
  return crypto.createHash('md5').update(buf).digest();
}

function buildPdfFromObjects(objects, rootId, extraTrailer = '') {
  const chunks = [Buffer.from('%PDF-1.4\n%\xff\xff\xff\xff\n', 'latin1')];
  let offset = chunks[0].length;
  const offsets = new Map();

  for (const obj of objects) {
    offsets.set(obj.id, offset);
    const header = Buffer.from(`${obj.id} 0 obj\n`, 'latin1');
    const body = Buffer.isBuffer(obj.body) ? obj.body : Buffer.from(obj.body, 'latin1');
    const footer = Buffer.from('\nendobj\n', 'latin1');
    chunks.push(header, body, footer);
    offset += header.length + body.length + footer.length;
  }

  const maxId = Math.max(...objects.map((o) => o.id));
  const xrefOffset = offset;
  const xrefLines = [`xref\n0 ${maxId + 1}\n0000000000 65535 f \n`];
  for (let id = 1; id <= maxId; id++) {
    const pos = offsets.get(id);
    if (pos == null) {
      xrefLines.push('0000000000 65535 f \n');
    } else {
      xrefLines.push(`${String(pos).padStart(10, '0')} 00000 n \n`);
    }
  }
  xrefLines.push(
    `trailer\n<< /Size ${maxId + 1} /Root ${rootId} 0 R ${extraTrailer}>>\nstartxref\n${xrefOffset}\n%%EOF\n`,
  );
  chunks.push(Buffer.from(xrefLines.join(''), 'latin1'));
  return Buffer.concat(chunks);
}

function makeTextStream(text) {
  const safe = text.replace(/[()\\]/g, '\\$&');
  return `BT /F1 18 Tf 72 720 Td (${safe}) Tj ET`;
}

function buildStep2TestPdf() {
  const streams = [
    makeTextStream('Cover Portrait Page'),
    makeTextStream('Roman Page i Landscape'),
    makeTextStream('Roman Page ii Square'),
    makeTextStream('Arabic Page 1 A4 Wide'),
  ];
  const objs = [
    {
      id: 1,
      body: '<< /Type /Catalog /Pages 2 0 R /PageLabels << /Nums [ 0 << /P (Cover) >> 1 << /S /r >> 3 << /S /D >> ] >> >>',
    },
    {
      id: 2,
      body: '<< /Type /Pages /Count 4 /Kids [ 3 0 R 4 0 R 5 0 R 6 0 R ] >>',
    },
    {
      id: 3,
      body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 8 0 R /Annots [ 12 0 R 13 0 R ] >>',
    },
    {
      id: 4,
      body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 792 612] /Resources << /Font << /F1 7 0 R >> >> /Contents 9 0 R >>',
    },
    {
      id: 5,
      body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 500 500] /Resources << /Font << /F1 7 0 R >> >> /Contents 10 0 R >>',
    },
    {
      id: 6,
      body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 595] /Resources << /Font << /F1 7 0 R >> >> /Contents 11 0 R >>',
    },
    {
      id: 7,
      body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    },
    ...streams.map((s, i) => ({
      id: 8 + i,
      body: `<< /Length ${Buffer.byteLength(s, 'latin1')} >>\nstream\n${s}\nendstream`,
    })),
    {
      id: 12,
      body: '<< /Type /Annot /Subtype /Link /Rect [72 680 260 710] /Border [0 0 0] /Dest [5 0 R /Fit] >>',
    },
    {
      id: 13,
      body: '<< /Type /Annot /Subtype /Link /Rect [72 620 260 650] /Border [0 0 0] /A << /S /URI /URI (https://example.com/docs?a=1&b=2) >> >>',
    },
  ];
  return buildPdfFromObjects(objs, 1);
}

function buildEncryptedTestPdf(userPassword, ownerPassword = `${userPassword}-owner`) {
  const fileId = Buffer.from('0123456789abcdef', 'latin1');
  const pInt = -4;
  const pBuf = Buffer.allocUnsafe(4);
  pBuf.writeInt32LE(pInt, 0);

  const paddedUser = padPdfPassword(userPassword);
  const paddedOwner = padPdfPassword(ownerPassword);
  const ownerKey = md5(paddedOwner).subarray(0, 5);
  const oEntry = rc4(ownerKey, paddedUser);

  const fileKey = md5(Buffer.concat([paddedUser, oEntry, pBuf, fileId])).subarray(0, 5);
  const uEntry = rc4(fileKey, PDF_PADDING);

  function objKey(objId) {
    const idBytes = Buffer.from([objId & 0xff, (objId >> 8) & 0xff, (objId >> 16) & 0xff, 0, 0]);
    return md5(Buffer.concat([fileKey, idBytes])).subarray(0, 10);
  }

  const plainStream = Buffer.from(makeTextStream('Encrypted Secret Page'), 'latin1');
  const encStream = rc4(objKey(5), plainStream);
  const streamBody = Buffer.concat([
    Buffer.from(`<< /Length ${encStream.length} >>\nstream\n`, 'latin1'),
    encStream,
    Buffer.from('\nendstream', 'latin1'),
  ]);

  const objs = [
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Count 1 /Kids [ 3 0 R ] >>' },
    {
      id: 3,
      body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    },
    { id: 4, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' },
    { id: 5, body: streamBody },
    {
      id: 6,
      body: `<< /Filter /Standard /V 1 /R 2 /Length 40 /P ${pInt} /O <${oEntry.toString('hex')}> /U <${uEntry.toString('hex')}> >>`,
    },
  ];
  return buildPdfFromObjects(objs, 1, `/Encrypt 6 0 R /ID [<${fileId.toString('hex')}> <${fileId.toString('hex')}>] `);
}

function extractBalancedSnippet(source, anchor) {
  const idx = source.indexOf(anchor);
  assert.notEqual(idx, -1, `Anchor not found in source: ${anchor}`);
  const braceStart = source.indexOf('{', idx);
  assert.notEqual(braceStart, -1, `Opening brace not found for: ${anchor}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escaped = false;
  for (let i = braceStart; i < source.length; i++) {
    const ch = source[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if ((inSingle || inDouble || inTemplate) && ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inDouble && !inTemplate && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && !inTemplate && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && ch === '`') {
      inTemplate = !inTemplate;
      continue;
    }
    if (inSingle || inDouble || inTemplate) continue;
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        const end = source[i + 1] === ';' ? i + 2 : i + 1;
        return source.slice(idx, end);
      }
    }
  }
  throw new Error(`Unclosed block for anchor: ${anchor}`);
}

test('pdfjs parses mixed page aspects, custom /PageLabels, and internal/external Link annotations', async () => {
  const pdfBytes = new Uint8Array(buildStep2TestPdf());
  const pdf = await pdfjsLib.getDocument({ data: pdfBytes, verbosity: 0 }).promise;
  try {
    assert.equal(pdf.numPages, 4);

    const labels = await pdf.getPageLabels();
    assert.deepEqual(labels, ['Cover', 'i', 'ii', '1']);

    const expectedDims = [
      { w: 612, h: 792 },
      { w: 792, h: 612 },
      { w: 500, h: 500 },
      { w: 842, h: 595 },
    ];
    for (let i = 0; i < 4; i++) {
      const page = await pdf.getPage(i + 1);
      const vp = page.getViewport({ scale: 1 });
      assert.equal(Math.round(vp.width), expectedDims[i].w);
      assert.equal(Math.round(vp.height), expectedDims[i].h);
    }

    const page1 = await pdf.getPage(1);
    const annots = await page1.getAnnotations({ intent: 'display' });
    const links = annots.filter((a) => a.subtype === 'Link');
    assert.equal(links.length, 2);

    const internalLink = links.find((a) => Array.isArray(a.dest));
    assert.ok(internalLink, 'expected internal Link annotation with dest array');
    const destPageIdx = await pdf.getPageIndex(internalLink.dest[0]);
    assert.equal(destPageIdx, 2); // 3rd page (1-based page 3, label 'ii')

    const externalLink = links.find((a) => typeof a.url === 'string');
    assert.equal(externalLink?.url, 'https://example.com/docs?a=1&b=2');
  } finally {
    await pdf.destroy();
  }
});

test('pdfjs invokes onPassword for NEED_PASSWORD and INCORRECT_PASSWORD then unlocks encrypted PDF', async () => {
  const encBytes = new Uint8Array(buildEncryptedTestPdf('openfrontier42'));
  const reasons = [];
  let attempt = 0;

  const loadingTask = pdfjsLib.getDocument({ data: encBytes, verbosity: 0 });
  loadingTask.onPassword = (updatePassword, reason) => {
    reasons.push(reason);
    attempt++;
    if (attempt === 1) {
      assert.equal(reason, pdfjsLib.PasswordResponses.NEED_PASSWORD);
      updatePassword('wrong-password');
    } else {
      assert.equal(reason, pdfjsLib.PasswordResponses.INCORRECT_PASSWORD);
      updatePassword('openfrontier42');
    }
  };

  const pdf = await loadingTask.promise;
  try {
    assert.equal(pdf.numPages, 1);
    assert.deepEqual(reasons, [
      pdfjsLib.PasswordResponses.NEED_PASSWORD,
      pdfjsLib.PasswordResponses.INCORRECT_PASSWORD,
    ]);
    const page1 = await pdf.getPage(1);
    const content = await page1.getTextContent();
    const text = content.items.map((item) => item.str).join(' ');
    assert.match(text, /Encrypted Secret Page/);
  } finally {
    await pdf.destroy();
  }
});

test('Step 2 helpers in public/app.js resolve labels, fit mixed aspects cleanly, binary-search wraps, and sanitize links', async () => {
  const appSource = fs.readFileSync(path.join(ROOT_DIR, 'public/app.js'), 'utf8');
  const snippets = [
    extractBalancedSnippet(appSource, 'function clamp(n, min, max)'),
    extractBalancedSnippet(appSource, 'function getPageNaturalAspect(idx)'),
    extractBalancedSnippet(appSource, 'function getFittedPageMetrics(idx, frameW, frameH)'),
    extractBalancedSnippet(appSource, 'function findScrollWrapIndexAtY(targetY)'),
    extractBalancedSnippet(appSource, 'function hasCustomPageLabels()'),
    extractBalancedSnippet(appSource, 'function getPageDisplayLabel(oneBasedPage)'),
    extractBalancedSnippet(appSource, 'function formatPageRef(oneBasedPage)'),
    extractBalancedSnippet(appSource, 'function resolvePageQueryToNumber(rawQuery)'),
    extractBalancedSnippet(appSource, 'const flipBookLinkService ='),
  ].join('\n\n');

  const openedUrls = [];
  const jumps = [];
  const toasts = [];
  const mockWraps = [
    { top: 0, offsetHeight: 700 },
    { top: 720, offsetHeight: 380 },
    { top: 1120, offsetHeight: 500 },
    { top: 1640, offsetHeight: 420 },
  ];

  const context = {
    Math,
    Number,
    String,
    Array,
    URL,
    state: {
      totalPages: 4,
      pageH: 700,
      pageAspect: 612 / 792,
      pageAspects: [612 / 792, 792 / 612, 1.0, 842 / 595],
      pageLabels: ['Cover', 'i', 'ii', '1'],
      pdfDoc: {
        async getDestination(name) {
          return name === 'sec-ii' ? [{ num: 5, gen: 0 }] : null;
        },
        async getPageIndex(ref) {
          if (ref?.num === 5) return 2;
          if (ref?.num === 4) return 1;
          return 0;
        },
      },
    },
    els: {
      scrollPages: { children: mockWraps },
    },
    getScrollWrapOffset(w) {
      return { top: w.top };
    },
    async jumpToPage(pageNum, anim, opts) {
      jumps.push({ pageNum, anim, opts });
    },
    showToast(msg, opts) {
      toasts.push({ msg, opts });
    },
    window: {
      open(url, target, features) {
        openedUrls.push({ url, target, features });
      },
    },
  };

  vm.createContext(context);
  vm.runInContext(
    `${snippets}\nthis.__exports = { hasCustomPageLabels, getPageDisplayLabel, formatPageRef, resolvePageQueryToNumber, getFittedPageMetrics, findScrollWrapIndexAtY, flipBookLinkService };`,
    context,
  );
  const helpers = context.__exports;

  // Custom page label resolution & formatting
  assert.equal(helpers.hasCustomPageLabels(), true);
  assert.equal(helpers.getPageDisplayLabel(1), 'Cover');
  assert.equal(helpers.formatPageRef(2), 'i (2)');
  assert.equal(helpers.resolvePageQueryToNumber('Cover'), 1);
  assert.equal(helpers.resolvePageQueryToNumber('II'), 3); // case-insensitive label match
  assert.equal(helpers.resolvePageQueryToNumber('ii (3/4)'), 3); // formatted label match
  assert.equal(helpers.resolvePageQueryToNumber('p. 4'), 4);

  // Mixed portrait/landscape letterboxing inside a portrait flip frame
  const fitPortrait = helpers.getFittedPageMetrics(0, 500, 647);
  assert.equal(fitPortrait.isFitted, false);
  const fitLandscape = helpers.getFittedPageMetrics(1, 500, 700);
  assert.equal(fitLandscape.isFitted, true);
  assert.equal(fitLandscape.w, 500);
  assert.ok(fitLandscape.h < 400);
  assert.ok(fitLandscape.top > 140);
  assert.equal(fitLandscape.left, 0);

  // Binary search over heterogeneous-height scroll wraps
  assert.equal(helpers.findScrollWrapIndexAtY(100), 0);
  assert.equal(helpers.findScrollWrapIndexAtY(900), 1);
  assert.equal(helpers.findScrollWrapIndexAtY(1200), 2);
  assert.equal(helpers.findScrollWrapIndexAtY(1900), 3);

  // Link service internal destination + history recording & safe external URL handling
  await helpers.flipBookLinkService.goToDestination('sec-ii');
  assert.deepEqual(JSON.parse(JSON.stringify(jumps)), [
    { pageNum: 3, anim: false, opts: { recordHistory: true, reason: 'link' } },
  ]);

  const aSafe = {};
  helpers.flipBookLinkService.addLinkAttributes(aSafe, 'https://example.org/test');
  assert.equal(aSafe.href, 'https://example.org/test');
  assert.equal(aSafe.rel, 'noopener noreferrer nofollow');

  const aUnsafe = {};
  helpers.flipBookLinkService.addLinkAttributes(aUnsafe, 'javascript:alert(1)');
  assert.equal(aUnsafe.href, '#');
  assert.equal(typeof aUnsafe.onclick, 'function');
  let prevented = false;
  aUnsafe.onclick({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(openedUrls.length, 0);
});

test('server.mjs serves Step 2 UI/assets and byte-ranges mixed-aspect PDF cleanly', async () => {
  fs.mkdirSync(SCRATCH_PARENT, { recursive: true });
  const tempDevRoot = fs.mkdtempSync(path.join(SCRATCH_PARENT, 'flipbook-step2-'));
  const samplePdfPath = path.join(tempDevRoot, 'mixed-step2.pdf');
  fs.writeFileSync(samplePdfPath, buildStep2TestPdf());

  const serverProc = spawn(
    process.execPath,
    [path.join(ROOT_DIR, 'server.mjs'), '--port', '0', '--dir', tempDevRoot],
    {
      env: { ...process.env, DEVELOPER_ROOT: tempDevRoot },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  try {
    const serverJsonPath = path.join(tempDevRoot, 'data', 'flipbook-reader', 'server.json');
    let serverInfo = null;
    for (let i = 0; i < 60; i++) {
      if (fs.existsSync(serverJsonPath)) {
        try {
          serverInfo = JSON.parse(fs.readFileSync(serverJsonPath, 'utf8'));
          if (serverInfo?.port) break;
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(serverInfo?.port, 'expected server.mjs to write server.json with listening port');
    const baseUrl = `http://127.0.0.1:${serverInfo.port}`;

    const [htmlRes, cssRes, flipRes, appRes] = await Promise.all([
      fetch(`${baseUrl}/`),
      fetch(`${baseUrl}/assets/styles.css`),
      fetch(`${baseUrl}/assets/flip-engine.js`),
      fetch(`${baseUrl}/assets/app.js`),
    ]);
    assert.equal(htmlRes.status, 200);
    assert.equal(cssRes.status, 200);
    assert.equal(flipRes.status, 200);
    assert.equal(appRes.status, 200);

    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(htmlRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(htmlRes.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.match(htmlRes.headers.get('content-security-policy') || '', /script-src 'self'/);
    assert.equal(appRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(appRes.headers.get('content-security-policy'), null);

    const [html, css, flipJs, appJs] = await Promise.all([
      htmlRes.text(),
      cssRes.text(),
      flipRes.text(),
      appRes.text(),
    ]);
    assert.match(html, /id="passwordModal"/);
    assert.match(css, /\.fb-page-sheet\.is-fitted/);
    assert.match(css, /\.annotationLayer/);
    assert.match(flipJs, /isFittedAspect/);
    assert.match(appJs, /AnnotationLayer/);
    assert.match(appJs, /getPageLabels/);
    assert.match(appJs, /onPassword/);

    const regRes = await fetch(`${baseUrl}/api/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ path: samplePdfPath }),
    });
    assert.equal(regRes.status, 200);
    const regJson = await regRes.json();
    assert.ok(regJson?.id);

    const rangeRes = await fetch(`${baseUrl}/api/book/${regJson.id}.pdf`, {
      headers: { Range: 'bytes=0-31' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('x-content-type-options'), 'nosniff');
    const buf = Buffer.from(await rangeRes.arrayBuffer());
    assert.equal(buf.length, 32);
    assert.equal(buf.subarray(0, 8).toString('latin1'), '%PDF-1.4');
  } finally {
    serverProc.kill('SIGTERM');
    await new Promise((r) => serverProc.once('exit', r));
    fs.rmSync(tempDevRoot, { recursive: true, force: true });
  }
});

test('batched runSearch preserves order, calls page.cleanup for unseen pages, and caps rendered DOM hits', async () => {
  const appSource = fs.readFileSync(path.join(ROOT_DIR, 'public/app.js'), 'utf8');
  const snippets = [
    extractBalancedSnippet(appSource, 'async function getPagePlainText(pageNum, docOverride = null)'),
    'const SEARCH_BATCH_SIZE = 6;',
    'const MAX_SEARCH_DOM_HITS = 250;',
    extractBalancedSnippet(appSource, 'async function runSearch(query)'),
  ].join('\n\n');

  const cleanedPages = [];
  const totalPages = 270;
  const mockDoc = {
    async getPage(pageNum) {
      return {
        async getTextContent() {
          return {
            items: [{ str: `Alpha sample keyword on page ${pageNum}`, hasEOL: false }],
          };
        },
        cleanup() {
          cleanedPages.push(pageNum);
        },
      };
    },
  };

  const appendedHits = [];
  const searchResults = {
    innerHTML: '',
    appendChild(node) {
      if (node._children) appendedHits.push(...node._children);
      else appendedHits.push(node);
    },
  };
  const searchStatus = { textContent: '' };

  const context = {
    Math,
    Promise,
    setTimeout,
    state: {
      totalPages,
      pdfDoc: mockDoc,
      searchQuery: '',
      searchAbortId: 0,
      scrollMode: 'flip',
      textCache: new Map(),
      renderedMap: new Map([[0, { canvas: {} }]]), // page 1 stays active (index 0)
    },
    els: {
      searchResults,
      searchStatus,
    },
    document: {
      createDocumentFragment() {
        return {
          _children: [],
          get childNodes() { return this._children; },
          appendChild(c) { this._children.push(c); },
        };
      },
      createElement(tag) {
        return {
          tagName: tag,
          className: '',
          innerHTML: '',
          addEventListener() {},
        };
      },
    },
    getVisibleScrollIndices() { return []; },
    getVisibleIndices() { return []; },
    paintSearchHighlightsOnPage() {},
    formatPageRef(p) { return String(p); },
    escapeHtml(s) { return String(s); },
    buildHighlightedSnippetHtml(s) { return String(s); },
    jumpToPage() {},
  };

  vm.createContext(context);
  vm.runInContext(`${snippets}\nthis.__exports = { runSearch };`, context);

  await context.__exports.runSearch('keyword');

  assert.equal(appendedHits.length, 250);
  assert.match(searchStatus.textContent, /Found 270 pages matching "keyword" \(showing first 250\)/);
  // Active rendered page 1 (idx 0) was NOT cleaned up, while unrendered pages 2..270 were cleaned up
  assert.equal(cleanedPages.includes(1), false);
  assert.equal(cleanedPages.length, 269);
  assert.equal(context.state.textCache.size, 270);
  // Results stayed strictly in ascending page order across parallel batches
  assert.match(appendedHits[0].innerHTML, /Page 1</);
  assert.match(appendedHits[249].innerHTML, /Page 250</);
});
