const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = [
  fs.readFileSync(path.join(__dirname, '../src/core/settings.js'), 'utf8'),
  fs.readFileSync(path.join(__dirname, '../src/core/language-preference.js'), 'utf8'),
  fs.readFileSync(path.join(__dirname, '../src/content/settings-bridge.js'), 'utf8'),
].join('\n');

// Storage and the stylesheet fetch both settle on a later turn.
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

// Runs the bridge the way a content script would: one extension API, a real
// documentElement, and a fetch we control. No browser and no jsdom.
function load({ root, fetch: fetchImpl, stored = {}, embedUrl, now, manifest }) {
  const nodes = [];
  const documentElement = {
    dataset: {},
    appendChild(node) { nodes.push(node); },
  };
  const calls = [];
  const messages = [];
  const dispatched = [];
  let keydownHandler;
  let onMessage;
  let onStorageChanged;
  const RealDate = Date;
  const FixedDate = now ? class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now.getTime(); }
  } : undefined;
  const sandbox = {
    ...(FixedDate ? { Date: FixedDate } : {}),
    Element: class {},
    CustomEvent: class {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
    document: {
      documentElement,
      createElement(tag) { return { tagName: tag, textContent: '' }; },
      getElementById(id) { return id === 'ytsc-overlay' ? {} : null; },
      querySelector() { return { getAttribute: () => 'true' }; },
      addEventListener() {},
      dispatchEvent(event) { dispatched.push(event); },
    },
    fetch(url) {
      calls.push(url);
      return fetchImpl(url);
    },
    window: {
      addEventListener(type, fn) { if (type === 'keydown') keydownHandler = fn; },
    },
    chrome: {
      runtime: {
        getURL: (file) => root + file,
        ...(manifest ? { getManifest: () => manifest } : {}),
        onMessage: { addListener(fn) { onMessage = fn; } },
      },
      storage: {
        sync: {
          get() { return Promise.resolve(stored); },
          set() { return Promise.resolve(); },
        },
        // The learned caption language lives here, never in sync.
        local: {
          get(defaults) { return Promise.resolve(defaults); },
          set() { return Promise.resolve(); },
        },
        onChanged: { addListener(fn) { onStorageChanged = fn; } },
      },
    },
  };
  sandbox.window.top = sandbox.window;
  if (embedUrl) {
    sandbox.location = new URL(embedUrl);
    sandbox.URLSearchParams = URLSearchParams;
    sandbox.window.parent = sandbox.window.top = { postMessage(...args) { messages.push(args); } };
  }
  vm.runInNewContext(source, sandbox);
  return {
    onMessage,
    onStorageChanged,
    messages,
    dispatched,
    keydownHandler,
    nodes,
    documentElement,
    calls,
    sheet: nodes.find((node) => node.id === 'ytsc-styles'),
  };
}

test('Safari loads styles.css with a link and does not fetch it', () => {
  const root = 'safari-web-extension://id/';
  const { sheet, calls } = load({
    root,
    fetch: () => { throw new Error('Safari should not fetch the sheet'); },
  });
  assert.equal(sheet.tagName, 'link');
  assert.equal(sheet.rel, 'stylesheet');
  assert.equal(sheet.href, `${root}src/content/styles.css`);
  assert.deepEqual(calls, []);
});

test('the demo player answers the popup and hands off the tour with the master switch off', () => {
  const options = {
    root: 'safari-web-extension://id/',
    stored: { enabled: false },
    embedUrl: 'https://www.youtube-nocookie.com/embed/abc?origin=https%3A%2F%2Fstable.monster',
  };
  const { onMessage, messages } = load(options);
  let answer;
  onMessage({ type: 'ytsc:has-embedded-video' }, {}, (value) => { answer = value; });
  assert.equal(answer, true);
  assert.deepEqual(messages, [['ytsc:player-present', 'https://stable.monster']]);
  assert.deepEqual(load({ ...options, embedUrl: 'https://www.youtube-nocookie.com/embed/abc' }).messages, []);
});

test('Chrome and Firefox rely on manifest CSS without fetching a duplicate copy', async () => {
  for (const root of ['chrome-extension://id/', 'moz-extension://id/']) {
    const { sheet, calls, documentElement } = load({
      root,
      stored: { style: 'boring', size: 'large', sizeLadder: 2 },
      fetch: () => { throw new Error('Chrome/Firefox should not duplicate manifest styles via fetch'); },
    });
    await flush();
    await flush();
    assert.equal(sheet, undefined, `${root} does not inject a second #ytsc-styles node`);
    assert.deepEqual(calls, []);
    assert.equal(documentElement.dataset.ytscStyle, 'boring');
    assert.equal(documentElement.dataset.ytscSize, 'large');
    assert.equal(documentElement.dataset.ytscClean, 'true');
  }
});

test('the master switch is published only once storage is read', async () => {
  const { documentElement } = load({ root: 'chrome-extension://abc/', fetch: async () => ({ ok: true, text: async () => '' }), stored: { enabled: false } });
  assert.equal(documentElement.dataset.ytscEnabled, undefined, 'main.js waits instead of assuming on');
  assert.equal(documentElement.dataset.ytscStyle, 'frosted', 'looks start at their defaults');
  await flush();
  await flush();
  assert.equal(documentElement.dataset.ytscEnabled, 'false');
});

test("Short's pink highlight is the default on every browser, and switchable to yellow", async () => {
  for (const root of ['safari-web-extension://id/', 'chrome-extension://id/', 'moz-extension://id/']) {
    const okFetch = () => Promise.resolve({ ok: true, text: () => Promise.resolve('') });
    const fresh = load({ root, fetch: root.startsWith('safari-') ? () => Promise.reject(new Error('unused')) : okFetch });
    assert.equal(fresh.documentElement.dataset.ytscTiktokColor, 'pink', `${root} defaults to pink`);
    const yellow = load({
      root,
      fetch: root.startsWith('safari-') ? () => Promise.reject(new Error('unused')) : okFetch,
      stored: { tiktokColor: 'yellow' },
    });
    await flush();
    await flush();
    assert.equal(yellow.documentElement.dataset.ytscTiktokColor, 'yellow', `${root} switches to yellow`);
  }
});

test('settings shortcuts ask the page world to show a toast via ytsc:toast', async () => {
  const { keydownHandler, dispatched, documentElement } = load({
    root: 'chrome-extension://id/',
    fetch: () => Promise.resolve({ ok: true, text: () => Promise.resolve('') }),
  });
  await flush();
  await flush();
  let prevented = false;
  keydownHandler({
    key: 'h',
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    repeat: false,
    target: null,
    preventDefault() { prevented = true; },
    stopImmediatePropagation() {},
  });
  assert.equal(prevented, true);
  assert.equal(documentElement.dataset.ytscHighlight, 'false');
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].type, 'ytsc:toast');
  assert.deepEqual(JSON.parse(dispatched[0].detail), { text: 'Word highlight: off', durationMs: 1200 });

  keydownHandler({
    key: 'C',
    shiftKey: true,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    repeat: false,
    target: null,
    preventDefault() {},
    stopImmediatePropagation() {},
  });
  assert.equal(documentElement.dataset.ytscClean, 'false');
  assert.deepEqual(JSON.parse(dispatched.at(-1).detail), { text: 'Clean captions: off', durationMs: 1200 });

  keydownHandler({
    key: 'C',
    shiftKey: true,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    repeat: false,
    target: null,
    preventDefault() {},
    stopImmediatePropagation() {},
  });
  assert.equal(documentElement.dataset.ytscClean, 'true');
  assert.deepEqual(JSON.parse(dispatched.at(-1).detail), {
    text: 'Clean captions: on (hides fillers, false starts, sound tags and >>)',
    durationMs: 1200,
  });
});

test('data-ytsc-festive is published only during the festive season when enabled', async () => {
  const root = 'chrome-extension://id/';
  const okFetch = () => Promise.resolve({ ok: true, text: () => Promise.resolve('') });

  const inSeason = load({ root, fetch: okFetch, now: new Date(2026, 11, 25) });
  assert.equal(inSeason.documentElement.dataset.ytscFestive, 'true');
  inSeason.onStorageChanged({ festive: { newValue: false } }, 'sync');
  assert.equal(inSeason.documentElement.dataset.ytscFestive, undefined);
  inSeason.onStorageChanged({ festive: { newValue: true } }, 'sync');
  assert.equal(inSeason.documentElement.dataset.ytscFestive, 'true');

  const disabled = load({ root, fetch: okFetch, stored: { festive: false }, now: new Date(2026, 11, 25) });
  await flush();
  await flush();
  assert.equal(disabled.documentElement.dataset.ytscFestive, undefined);

  const outOfSeason = load({ root, fetch: okFetch, stored: { festive: true }, now: new Date(2026, 6, 1) });
  await flush();
  await flush();
  assert.equal(outOfSeason.documentElement.dataset.ytscFestive, undefined);
  outOfSeason.onStorageChanged({ festive: { newValue: true } }, 'sync');
  assert.equal(outOfSeason.documentElement.dataset.ytscFestive, undefined);
});

test('Alt+C does not write data-ytsc-style a second time when storage echoes the saved value', async () => {
  const { keydownHandler, onStorageChanged, documentElement } = load({
    root: 'chrome-extension://id/',
    fetch: () => Promise.resolve({ ok: true, text: () => Promise.resolve('') }),
  });
  await flush();
  await flush();

  let styleWrites = 0;
  let styleValue = documentElement.dataset.ytscStyle;
  Object.defineProperty(documentElement.dataset, 'ytscStyle', {
    get() { return styleValue; },
    set(v) { styleWrites++; styleValue = v; },
    configurable: true,
    enumerable: true,
  });

  keydownHandler({
    key: 'ç',
    code: 'KeyC',
    shiftKey: false,
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    repeat: false,
    target: null,
    preventDefault() {},
    stopImmediatePropagation() {},
  });
  assert.equal(styleValue, 'tiktok');
  assert.equal(styleWrites, 1);

  // Storage echoes the same value back: skip the redundant DOM write.
  onStorageChanged({ style: { newValue: 'tiktok' } }, 'sync');
  assert.equal(styleWrites, 1, 'storage echo must not re-write unchanged data-ytsc-style');
});

test('`w` cycles through Glass lens, below Clear, only in a build that has the glass', async () => {
  const pressW = (keydownHandler) => keydownHandler({
    key: 'w', shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, repeat: false, target: null,
    preventDefault() {}, stopImmediatePropagation() {},
  });
  const okFetch = () => Promise.resolve({ ok: true, text: () => Promise.resolve('') });
  const safari = load({
    root: 'safari-web-extension://id/', fetch: okFetch, stored: { frostedWindow: 'solid' },
    manifest: { content_scripts: [{ js: ['src/content/liquid-glass.js', 'src/content/overlay.js'] }] },
  });
  await flush();
  await flush();
  pressW(safari.keydownHandler);
  assert.equal(safari.documentElement.dataset.ytscFrostedWindow, 'lens');
  assert.equal(JSON.parse(safari.dispatched.at(-1).detail).text, 'Frosted panel: Glass lens');
  pressW(safari.keydownHandler);
  assert.equal(safari.documentElement.dataset.ytscFrostedWindow, 'clear');

  const firefox = load({
    root: 'moz-extension://id/', fetch: okFetch, stored: { frostedWindow: 'solid' },
    manifest: { content_scripts: [{ js: ['moz-extension://id/src/content/liquid-glass.js', 'moz-extension://id/src/content/overlay.js'] }] },
  });
  await flush();
  await flush();
  pressW(firefox.keydownHandler);
  assert.equal(firefox.documentElement.dataset.ytscFrostedWindow, 'lens', 'Firefox resolved manifest URLs');
  assert.equal(JSON.parse(firefox.dispatched.at(-1).detail).text, 'Frosted panel: Glass lens');

  const chrome = load({ root: 'chrome-extension://id/', fetch: okFetch, stored: { frostedWindow: 'solid' } });
  await flush();
  await flush();
  pressW(chrome.keydownHandler);
  assert.equal(chrome.documentElement.dataset.ytscFrostedWindow, 'clear', 'no lens to cycle through');
});
