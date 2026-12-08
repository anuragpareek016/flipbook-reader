import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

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

test('modal focus manager captures opener, prioritizes initial control, picks top modal, and restores focus', () => {
  const appSource = fs.readFileSync(path.join(ROOT_DIR, 'public/app.js'), 'utf8');
  const snippets = [
    "const modalFocusReturnMap = new WeakMap();",
    "const MODAL_FOCUSABLE_SELECTOR = 'button:not([disabled]):not([hidden]), [href], input:not([disabled]):not([type=\"hidden\"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex=\"-1\"])';",
    extractBalancedSnippet(appSource, 'function getVisibleTopModal()'),
    extractBalancedSnippet(appSource, 'function getModalFocusableElements(modalEl)'),
    extractBalancedSnippet(appSource, 'function captureModalOpener(modalEl)'),
    extractBalancedSnippet(appSource, 'function focusModalOnOpen(modalEl, preferredEl = null)'),
    extractBalancedSnippet(appSource, 'function restoreFocusAfterModalClose(modalEl)'),
  ].join('\n\n');

  class MockHTMLElement {
    constructor(id, { hidden = false, visible = true, children = [] } = {}) {
      this.id = id;
      this.hidden = hidden;
      this.isConnected = true;
      this.offsetParent = visible ? {} : null;
      this.children = children;
      this.parent = null;
      children.forEach((c) => {
        c.parent = this;
      });
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parent;
      }
      return false;
    }
    closest(sel) {
      if (sel === '[hidden]') {
        let cur = this;
        while (cur) {
          if (cur.hidden) return cur;
          cur = cur.parent;
        }
      }
      return null;
    }
    querySelectorAll() {
      return this.children;
    }
    focus() {
      context.document.activeElement = this;
    }
  }

  const openerBtn = new MockHTMLElement('btnOpenShortcuts');
  const firstModalBtn = new MockHTMLElement('btnFirst');
  const closeShortcutsBtn = new MockHTMLElement('btnCloseShortcuts');
  const hiddenBtn = new MockHTMLElement('btnHidden', { hidden: true, visible: false });
  const shortcutsModal = new MockHTMLElement('shortcutsModal', {
    hidden: true,
    children: [firstModalBtn, hiddenBtn, closeShortcutsBtn],
  });
  const passwordModal = new MockHTMLElement('passwordModal', { hidden: true });
  const libraryModal = new MockHTMLElement('libraryModal', { hidden: true });

  const context = {
    WeakMap,
    Array,
    HTMLElement: MockHTMLElement,
    document: { activeElement: openerBtn },
    els: {
      passwordModal,
      confirmModal: null,
      lookupModal: null,
      shortcutsModal,
      aboutModal: null,
      libraryModal,
    },
    getComputedStyle() {
      return { position: 'static' };
    },
    requestAnimationFrame(fn) {
      fn();
    },
  };

  vm.createContext(context);
  vm.runInContext(
    `${snippets}\nthis.__exports = { getVisibleTopModal, getModalFocusableElements, focusModalOnOpen, restoreFocusAfterModalClose };`,
    context,
  );
  const helpers = context.__exports;

  assert.equal(helpers.getVisibleTopModal(), null);

  shortcutsModal.hidden = false;
  helpers.focusModalOnOpen(shortcutsModal, closeShortcutsBtn);
  assert.equal(context.document.activeElement, closeShortcutsBtn);
  assert.equal(helpers.getModalFocusableElements(shortcutsModal).length, 2);
  assert.equal(helpers.getVisibleTopModal(), shortcutsModal);

  // Higher-priority modal stacks cleanly on top
  libraryModal.hidden = false;
  passwordModal.hidden = false;
  assert.equal(helpers.getVisibleTopModal(), passwordModal);

  passwordModal.hidden = true;
  libraryModal.hidden = true;
  shortcutsModal.hidden = true;
  helpers.restoreFocusAfterModalClose(shortcutsModal);
  assert.equal(context.document.activeElement, openerBtn);
});

test('Step 3 G shortcut, ?library=1 boot route, and :focus-visible accessibility CSS are present and wired', () => {
  const indexHtml = fs.readFileSync(path.join(ROOT_DIR, 'public/index.html'), 'utf8');
  const stylesCss = fs.readFileSync(path.join(ROOT_DIR, 'public/styles.css'), 'utf8');
  const appSource = fs.readFileSync(path.join(ROOT_DIR, 'public/app.js'), 'utf8');

  // Shortcut documented in modal matches keydown handler in app.js
  assert.match(indexHtml, /<span>Paper fiber texture<\/span>.*<kbd>G<\/kbd>/);
  assert.match(appSource, /case 'g':\s*case 'G':[\s\S]*?setPaperGrain\(!state\.paperGrain\)/);
  assert.match(appSource, /window\.__flipbookOpenLibrary = openLibraryModal;/);
  assert.match(appSource, /qs\.get\('library'\) === '1'/);

  // Focus-visible accessibility ring exists across interactive controls and wrapped inputs
  assert.match(stylesCss, /:is\(button, \[role="button"\], a\[href\], input, select, textarea, summary, \[tabindex\]\):focus-visible/);
  assert.match(stylesCss, /\.password-input-wrap:has\(\.password-input:focus-visible\)/);
  assert.match(stylesCss, /\.auto-num-wrap:has\(\.auto-num-input:focus-visible\)/);
});
