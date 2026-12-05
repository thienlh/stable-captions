const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
require('../src/core/settings.js');

const { Settings } = globalThis.YTSC;
const css = fs.readFileSync(path.join(__dirname, '../src/content/styles.css'), 'utf8');

test('every size has a matching styles.css rule (medium is the base value)', () => {
  const base = Number(css.match(/--ytsc-size:\s*([\d.]+);/)[1]);
  assert.equal(base, Settings.SIZE_VALUES.medium, 'base --ytsc-size is medium');
  for (const size of Settings.SIZES.filter((s) => s !== 'medium')) {
    const rule = css.match(new RegExp(`data-ytsc-size="${size}"\\] #ytsc-overlay \\{ --ytsc-size: ([\\d.]+); \\}`));
    assert.ok(rule, `styles.css rule for ${size}`);
    assert.equal(Number(rule[1]), Settings.SIZE_VALUES[size], `${size} value`);
  }
});

test('every window level has a styles.css rule (defaults are the base values)', () => {
  for (const level of Settings.WINDOWS.frosted.levels.filter((l) => l !== 'medium')) {
    assert.match(css, new RegExp(`data-ytsc-frosted-window="${level}"\\]`), `frosted ${level}`);
  }
  for (const level of Settings.WINDOWS.tiktok.levels.filter((l) => l !== 'off')) {
    assert.match(css, new RegExp(`data-ytsc-tiktok-window="${level}"\\]`), `short ${level}`);
  }
  for (const level of Settings.WINDOWS.boring.levels.filter((l) => l !== '75')) {
    assert.match(css, new RegExp(`data-ytsc-boring-window="${level}"\\]`), `boring ${level}`);
  }
});

test('defaults are valid values, with clean verbatim on', () => {
  const d = Settings.DEFAULTS;
  assert.ok(Settings.STYLES.includes(d.style));
  assert.ok(Settings.SIZES.includes(d.size));
  assert.ok(Settings.WINDOWS.frosted.levels.includes(d.frostedWindow));
  assert.ok(Settings.WINDOWS.tiktok.levels.includes(d.tiktokWindow));
  assert.ok(Settings.WINDOWS.boring.levels.includes(d.boringWindow));
  assert.equal(d.clean, true);
  assert.equal(d.cleanStrict, false, 'strict cleaning is opt-in');
  assert.equal(d.highlight, true);
  assert.equal(d.boringHighlight, false, 'Boring starts plain');
  assert.equal(Settings.STYLE_LABELS.tiktok, 'Short');
});

test('sizes saved on the old ladder keep how they look', () => {
  const { sizeMigration, SIZE_VALUES } = Settings;
  const OLD = { tiny: 0.03, xsmall: 0.036, small: 0.042, medium: 0.048 };
  for (const [size, value] of Object.entries(OLD)) {
    const patch = sizeMigration({ size });
    assert.equal(SIZE_VALUES[patch.size], value, `old ${size}`);
    assert.equal(patch.sizeLadder, 2);
  }
  assert.equal(sizeMigration({ size: 'xxlarge' }).size, 'xxlarge', 'old XXL gets the largest step');
});

test('size migration runs once, and leaves an unsaved size on the new default', () => {
  const { sizeMigration } = Settings;
  assert.equal(sizeMigration({ size: 'tiny', sizeLadder: 2 }), null, 'already moved');
  assert.deepEqual(sizeMigration({}), { sizeLadder: 2 }, 'nothing saved');
  assert.deepEqual(sizeMigration(), { sizeLadder: 2 });
});

test('word highlight off has a styles.css rule that beats both styles', () => {
  assert.match(css, /html\[data-ytsc-highlight="false"\] #ytsc-overlay \.ytsc-word\.ytsc-active/);
  const off = css.indexOf('data-ytsc-highlight="false"');
  assert.ok(off > css.lastIndexOf('html[data-ytsc-style="tiktok"] #ytsc-overlay .ytsc-word.ytsc-active'), 'comes after the Short rule');
});

test('every style has a label, a tag and window levels', () => {
  for (const style of Settings.STYLES) {
    assert.ok(Settings.STYLE_LABELS[style], `${style} label`);
    assert.ok(Settings.STYLE_TAGS[style], `${style} tag`);
    assert.ok(Settings.WINDOWS[style], `${style} window`);
  }
});

test('Boring shows every word at full contrast in the system font, with its own highlight', () => {
  const rule = css.match(/html\[data-ytsc-style="boring"\] #ytsc-overlay \{([^}]*)\}/);
  assert.ok(rule, 'boring overlay rule');
  assert.match(rule[1], /font-family: system-ui/);
  assert.match(rule[1], /transition: none/, 'no slide when the controls show');
  assert.match(css, /html\[data-ytsc-style="boring"\] #ytsc-overlay \.ytsc-word\.ytsc-active \{[^}]*opacity: 1/);
  assert.match(css, /html\[data-ytsc-style="boring"\]\[data-ytsc-boring-highlight="true"\] #ytsc-overlay \.ytsc-word\.ytsc-active/);
  assert.equal(Settings.highlightSetting('boring'), 'boringHighlight');
  assert.equal(Settings.highlightSetting('frosted'), 'highlight');
  assert.equal(Settings.highlightSetting('tiktok'), 'highlight');
});

test("Short's pink is a variable, so the highlight-off rule still wins", () => {
  assert.ok(Settings.TIKTOK_COLORS.includes(Settings.DEFAULTS.tiktokColor));
  assert.equal(Settings.DEFAULTS.tiktokColor, 'pink');
  assert.match(css, /html\[data-ytsc-tiktok-color="pink"\] #ytsc-overlay \{\s*--ytsc-tiktok-highlight-color: var\(--ytsc-pink-highlight-color\);/);
  assert.doesNotMatch(css, /data-ytsc-tiktok-color="pink"\][^{]*\.ytsc-word/, 'no color rule that outranks highlight off');
  assert.match(css, /--ytsc-pink-highlight-color: var\(--ytsc-hdr-pink-highlight-color\)/, 'HDR lifts the pink too');
  assert.equal(Settings.isSafari({ runtime: { getURL: () => 'safari-web-extension://id/' } }), true);
  assert.equal(Settings.isSafari({ runtime: { getURL: () => 'chrome-extension://id/' } }), false);
  assert.equal(Settings.isSafari(undefined), false);
});

test('popup preview opacity and blur constants match styles.css window rules', () => {
  const popup = fs.readFileSync(path.join(__dirname, '../src/popup/popup.js'), 'utf8');
  const frostedMatch = popup.match(/const FROSTED_LEVELS = (\{[^}]+\});/);
  const boxMatch = popup.match(/const BOX_ALPHA = (\{[^}]+\});/);
  assert.ok(frostedMatch, 'FROSTED_LEVELS in popup.js');
  assert.ok(boxMatch, 'BOX_ALPHA in popup.js');
  const frosted = new Function(`return (${frostedMatch[1]})`)();
  const box = new Function(`return (${boxMatch[1]})`)();

  const baseAlpha = Number(css.match(/var\(--ytsc-panel-alpha,\s*([\d.]+)\)/)[1]);
  const baseBlur = Number(css.match(/var\(--ytsc-panel-blur,\s*(\d+)px\)/)[1]);
  assert.deepEqual(frosted.medium, [baseAlpha, baseBlur], 'frosted medium matches CSS fallback');
  for (const level of Settings.WINDOWS.frosted.levels.filter((l) => l !== 'medium')) {
    const rule = css.match(new RegExp(`data-ytsc-frosted-window="${level}"\\] \\{ --ytsc-panel-alpha: ([\\d.]+); --ytsc-panel-blur: (\\d+)px; \\}`));
    assert.ok(rule, `frosted ${level} CSS rule`);
    assert.deepEqual(frosted[level], [Number(rule[1]), Number(rule[2])], `frosted ${level}`);
  }
  for (const level of Settings.WINDOWS.tiktok.levels.filter((l) => l !== 'off')) {
    const rule = css.match(new RegExp(`data-ytsc-tiktok-window="${level}"\\] \\{ --ytsc-tt-alpha: ([\\d.]+); \\}`));
    assert.ok(rule, `tiktok ${level} CSS rule`);
    assert.equal(box[level], Number(rule[1]), `tiktok ${level}`);
  }
  for (const level of Settings.WINDOWS.boring.levels.filter((l) => l !== '75')) {
    const rule = css.match(new RegExp(`data-ytsc-boring-window="${level}"\\] \\{ --ytsc-boring-alpha: ([\\d.]+); \\}`));
    assert.ok(rule, `boring ${level} CSS rule`);
    assert.equal(box[level], Number(rule[1]), `boring ${level}`);
  }
});
