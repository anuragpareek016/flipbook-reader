import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const REPO_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SERVER_PATH = path.join(REPO_DIR, 'server.mjs');
const NODE_BIN = process.execPath;

const { sanitizeSettings, bookIdForPath, computePdfFingerprint } = await import(
  path.join(REPO_DIR, 'server.mjs')
);

function makeMinimalPdfBytes(tag) {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj<<>>endobj\n% ${tag} ${'x'.repeat(256)}\ntrailer<<>>\n%%EOF\n`,
    'utf8'
  );
}

async function startTempServer(devRoot) {
  const child = spawn(NODE_BIN, [SERVER_PATH, '--port', '0', '--no-server-info'], {
    env: { ...process.env, DEVELOPER_ROOT: devRoot },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let port = null;
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server start timeout: ${stderr}`)), 5000);
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      const m = /FLIPBOOK_READY port=(\d+)/.exec(buf);
      if (m) {
        port = Number(m[1]);
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early (${code}): ${stderr}`));
    });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const close = async () => {
    if (child.exitCode !== null) return;
    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r));
  };
  return { baseUrl, close };
}

test('sanitizeSettings strips unknown/prototype keys and clamps bounds', () => {
  const dirty = JSON.parse(
    '{"theme":"obsidian","readDark":true,"paperWarmth":190,"magPower":99,"clickMode":"hacked","ambientPreset":"rain","unknownKey":"evil","__proto__":{"polluted":true}}'
  );
  const clean = sanitizeSettings(dirty, { pageMode: 'double', theme: 'charcoal' });
  assert.equal(clean.theme, 'obsidian');
  assert.equal(clean.readDark, true);
  assert.equal(clean.paperWarmth, 100);
  assert.equal(clean.magPower, 4.5);
  assert.equal(clean.pageMode, 'double');
  assert.equal(clean.ambientPreset, 'Rain');
  assert.equal(Object.hasOwn(clean, 'clickMode'), false);
  assert.equal(Object.hasOwn(clean, 'unknownKey'), false);
  assert.equal(Object.hasOwn(clean, '__proto__'), false);
  assert.equal({}.polluted, undefined);
});

test('per-book annotations survive >100 recent books and legacy migration', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flipbook-test-'));
  const dataDir = path.join(tmpRoot, 'data', 'flipbook-reader');
  const pdfDir = path.join(tmpRoot, 'pdfs');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(pdfDir, { recursive: true });

  const oldPdf = path.join(pdfDir, 'book-000.pdf');
  fs.writeFileSync(oldPdf, makeMinimalPdfBytes('book-000'));
  const oldReal = fs.realpathSync(oldPdf);
  const oldId = bookIdForPath(oldReal);

  // Seed legacy inline library.json before boot
  fs.writeFileSync(
    path.join(dataDir, 'library.json'),
    JSON.stringify({
      books: [
        {
          id: oldId,
          path: oldReal,
          title: 'Book 000 Legacy',
          size: fs.statSync(oldReal).size,
          lastPage: 42,
          bookmarks: [5, 42],
          stickyTabs: [{ id: 'tab-5', page: 5, label: 'Ch1', color: 'mint' }],
          highlights: [
            { id: 'hl-1', page: 42, color: 'yellow', text: 'important quote', rects: [{ l: 10, t: 20, w: 30, h: 2 }] },
          ],
          marginNotes: [{ id: 'n-1', page: 42, xPct: 10, yPct: 12, color: 'yellow', text: 'remember' }],
          pinnedRefs: [],
          lastOpened: '2025-01-01T00:00:00.000Z',
        },
      ],
      settings: { readDark: true },
    }),
    'utf8'
  );

  const srv = await startTempServer(tmpRoot);
  try {
    // Legacy entry must migrate immediately to books/<id>.json (without reading external PDF bytes at boot)
    const migratedFile = path.join(dataDir, 'books', `${oldId}.json`);
    assert.equal(fs.existsSync(migratedFile), true);
    const migrated = JSON.parse(fs.readFileSync(migratedFile, 'utf8'));
    assert.equal(migrated.highlights.length, 1);

    // Opening the original file populates contentHash cleanly
    const openOrigRes = await fetch(`${srv.baseUrl}/api/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: oldPdf }),
    });
    assert.equal(openOrigRes.status, 200);
    const openedOrig = await openOrigRes.json();
    assert.equal(openedOrig.contentHash, computePdfFingerprint(oldReal));

    // Register 105 newer books via CLI --register so book-000 rolls past MAX_RECENT_BOOKS (100)
    for (let i = 1; i <= 105; i++) {
      const p = path.join(pdfDir, `book-${String(i).padStart(3, '0')}.pdf`);
      fs.writeFileSync(p, makeMinimalPdfBytes(`book-${i}`));
      const r = await fetch(`${srv.baseUrl}/api/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: p }),
      });
      assert.equal(r.status, 200);
    }

    // Confirm book-000 aged out of recent library index (capped at 100), yet its durable file survived
    const libResp = await fetch(`${srv.baseUrl}/api/library`);
    const lib = await libResp.json();
    assert.equal(lib.books.length, 100);
    assert.equal(lib.books.some((b) => b.id === oldId), false);
    assert.equal(fs.existsSync(migratedFile), true);

    // Move book-000 to a brand-new location & open it: contentHash matching restores everything!
    const movedPdf = path.join(pdfDir, 'moved-elsewhere.pdf');
    fs.renameSync(oldPdf, movedPdf);
    const reopenResp = await fetch(`${srv.baseUrl}/api/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: movedPdf }),
    });
    assert.equal(reopenResp.status, 200);
    const reopened = await reopenResp.json();
    assert.equal(reopened.lastPage, 42);
    assert.deepEqual(reopened.bookmarks, [5, 42]);
    assert.equal(reopened.highlights.length, 1);
    assert.equal(reopened.highlights[0].text, 'important quote');
    assert.equal(reopened.marginNotes.length, 1);
    assert.equal(reopened.stickyTabs.length, 1);
    assert.ok(reopened.relocatedFrom);
  } finally {
    await srv.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('missing books surface as missing, support relink/remove, and reject stale writes', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flipbook-relink-'));
  const pdfDir = path.join(tmpRoot, 'pdfs');
  fs.mkdirSync(pdfDir, { recursive: true });
  const pdfA = path.join(pdfDir, 'orig.pdf');
  const pdfB = path.join(pdfDir, 'reexported.pdf');
  fs.writeFileSync(pdfA, makeMinimalPdfBytes('orig-content'));
  fs.writeFileSync(pdfB, makeMinimalPdfBytes('reexported-modified-bytes-content'));

  const srv = await startTempServer(tmpRoot);
  try {
    const openRes = await (await fetch(`${srv.baseUrl}/api/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: pdfA }),
    })).json();

    const tNew = new Date(Date.now() + 5000).toISOString();
    const saveNew = await fetch(`${srv.baseUrl}/api/book-state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: openRes.id,
        lastPage: 19,
        bookmarks: [3, 19],
        updatedAt: tNew,
      }),
    });
    assert.equal(saveNew.status, 200);

    // Delete original file -> library reports missing: true
    fs.unlinkSync(pdfA);
    const lib = await (await fetch(`${srv.baseUrl}/api/library`)).json();
    const missingEntry = lib.books.find((b) => b.id === openRes.id);
    assert.ok(missingEntry);
    assert.equal(missingEntry.missing, true);
    assert.equal(missingEntry.lastPage, 19);

    // Manual relink to pdfB (different bytes)
    const relinkRes = await (await fetch(`${srv.baseUrl}/api/relink-book`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fromId: openRes.id, path: pdfB }),
    })).json();
    assert.equal(relinkRes.lastPage, 19);
    assert.deepEqual(relinkRes.bookmarks, [3, 19]);
    assert.notEqual(relinkRes.id, openRes.id);

    // Stale write from older updatedAt should not clobber newer state
    await fetch(`${srv.baseUrl}/api/book-state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: relinkRes.id,
        lastPage: 2,
        bookmarks: [],
        updatedAt: '2020-01-01T00:00:00.000Z',
      }),
    });
    const libAfterStale = await (await fetch(`${srv.baseUrl}/api/library`)).json();
    const afterEntry = libAfterStale.books.find((b) => b.id === relinkRes.id);
    assert.equal(afterEntry.lastPage, 19);
    assert.deepEqual(afterEntry.bookmarks, [3, 19]);

    // Clean removal
    const remRes = await fetch(`${srv.baseUrl}/api/library/remove`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: relinkRes.id }),
    });
    assert.equal(remRes.status, 200);
    const libFinal = await (await fetch(`${srv.baseUrl}/api/library`)).json();
    assert.equal(libFinal.books.some((b) => b.id === relinkRes.id), false);
  } finally {
    await srv.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('concurrent CLI --register and HTTP mutations do not corrupt or drop state', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flipbook-lock-'));
  const pdfDir = path.join(tmpRoot, 'pdfs');
  fs.mkdirSync(pdfDir, { recursive: true });
  const pdfs = [];
  for (let i = 0; i < 6; i++) {
    const p = path.join(pdfDir, `conc-${i}.pdf`);
    fs.writeFileSync(p, makeMinimalPdfBytes(`conc-${i}`));
    pdfs.push(p);
  }

  const srv = await startTempServer(tmpRoot);
  try {
    const httpTasks = pdfs.slice(0, 3).map((p) =>
      fetch(`${srv.baseUrl}/api/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: p }),
      }).then((r) => assert.equal(r.status, 200))
    );
    const cliTasks = pdfs.slice(3).map((p) =>
      execFileAsync(NODE_BIN, [SERVER_PATH, '--register', p], {
        env: { ...process.env, DEVELOPER_ROOT: tmpRoot },
      })
    );
    await Promise.all([...httpTasks, ...cliTasks]);

    const lib = await (await fetch(`${srv.baseUrl}/api/library`)).json();
    assert.equal(lib.books.length, 6);
  } finally {
    await srv.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
