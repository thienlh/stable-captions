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
  for (const level of Settings.WINDOWS.shodo.levels.filter((l) => l !== 'bare')) {
    assert.match(css, new RegExp(`data-ytsc-shodo-window="${level}"\\]`), `shodo ${level}`);
  }
});

test('defaults are valid values, with clean verbatim on', () => {
  const d = Settings.DEFAULTS;
  assert.ok(Settings.STYLES.includes(d.style));
  assert.ok(Settings.SIZES.includes(d.size));
  assert.ok(Settings.WINDOWS.frosted.levels.includes(d.frostedWindow));
  assert.ok(Settings.WINDOWS.tiktok.levels.includes(d.tiktokWindow));
  assert.ok(Settings.WINDOWS.boring.levels.includes(d.boringWindow));
  assert.ok(Settings.WINDOWS.shodo.levels.includes(d.shodoWindow));
  assert.ok(Settings.SHODO_HIGHLIGHTS.includes(d.shodoHighlight));
  assert.ok(Settings.SHODO_DIRECTIONS.includes(d.shodoDirection));
  assert.equal(Settings.STYLE_LABELS.shodo, 'Shodō');
  assert.equal(Settings.highlightSetting('shodo'), 'highlight');
  assert.equal(d.clean, true);
  assert.equal(d.cleanStrict, false, 'strict cleaning is opt-in');
  assert.equal(d.highlight, true);
  assert.equal(d.boringHighlight, false, 'Boring starts plain');
  assert.equal(Settings.STYLE_LABELS.tiktok, 'Short');
  assert.equal(d.festive, true, 'the festive theme is on by default (it only shows in season)');
});

test('the festive season runs from 1 December to 1 January, in local time', () => {
  const { isFestiveSeason, festiveActive } = Settings;
  assert.equal(isFestiveSeason(new Date(2026, 10, 30, 23, 59)), false);
  assert.equal(isFestiveSeason(new Date(2026, 11, 1)), true);
  assert.equal(isFestiveSeason(new Date(2026, 11, 31, 23, 59)), true);
  assert.equal(isFestiveSeason(new Date(2027, 0, 1, 23, 59)), true);
  assert.equal(isFestiveSeason(new Date(2027, 0, 2)), false);
  assert.equal(isFestiveSeason(new Date(2027, 6, 1)), false);
  const christmas = new Date(2026, 11, 25);
  assert.equal(festiveActive(true, christmas), true);
  assert.equal(festiveActive(undefined, christmas), true, 'unset is the default: on');
  assert.equal(festiveActive(false, christmas), false);
  assert.equal(festiveActive(true, new Date(2027, 2, 1)), false, 'out of season, the setting does nothing');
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
  assert.ok(off > css.lastIndexOf('html[data-ytsc-style="shodo"] #ytsc-overlay .ytsc-word.ytsc-active'), 'comes after the Shodō rule');
  assert.match(css, /html\[data-ytsc-highlight="false"\] #ytsc-overlay \.ytsc-word\.ytsc-spoken/, 'clears Shodō spoken dimming too');
});

test('Shodō bouten uses variables and vertical mode stays scoped to CJK captions', () => {
  assert.match(css, /html\[data-ytsc-shodo-highlight="bouten"\] #ytsc-overlay \{[^}]*--ytsc-shodo-emphasis: filled sesame/);
  assert.doesNotMatch(css, /data-ytsc-shodo-highlight="bouten"\][^{]*\.ytsc-word/, 'bouten must not outrank highlight off');
  assert.match(css, /html\[data-ytsc-style="shodo"\]\[data-ytsc-shodo-direction="vertical"\] #ytsc-overlay\[data-ytsc-cjk="true"\] \{[^}]*writing-mode: vertical-rl/);
  assert.deepEqual(Settings.windowLevels('shodo', true), Settings.WINDOWS.shodo.levels);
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

test('festive caption styles stay scoped to Frosted and Short, keep highlight-off winning, and avoid relative url()', () => {
  assert.match(css, /html\[data-ytsc-festive="true"\]\[data-ytsc-style="frosted"\] #ytsc-overlay/);
  assert.match(css, /html\[data-ytsc-festive="true"\]\[data-ytsc-style="frosted"\] \.html5-video-player\.playing-mode #ytsc-overlay::after \{\s*animation: ytsc-frost-snow/, 'Frosted snow animation is gated on playing-mode');
  assert.match(css, /@keyframes ytsc-frost-snow \{\s*from \{ background-position: 0 0; \}\s*to \{ background-position: 0 64px; \}\s*\}/, 'Frosted snow tile loops seamlessly');
  assert.match(css, /html\[data-ytsc-festive="true"\]\[data-ytsc-style="tiktok"\] #ytsc-overlay \{\s*--ytsc-tiktok-highlight-color: var\(--ytsc-festive-highlight-color\);/);
  assert.doesNotMatch(css, /data-ytsc-festive[^}]*boring/, 'Boring is never styled festively');
  assert.doesNotMatch(css, /data-ytsc-festive="true"\][^{]*\.ytsc-word(?![^{]*::after)[^{]*\{[^}]*color:/, 'no word color rule that outranks highlight off');
  assert.match(css, /data-ytsc-festive="true"\]\[data-ytsc-style="tiktok"\]:not\(\[data-ytsc-highlight="false"\]\) #ytsc-overlay \.ytsc-word\.ytsc-active::after/, 'Short snow puff respects highlight off');
  assert.match(css, /--ytsc-festive-highlight-color: var\(--ytsc-hdr-festive-highlight-color\)/, 'HDR lifts festive Short too');
  assert.match(css, /@media \(forced-colors: active\)/, 'forced-colors disables decorative festive styling');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*data-ytsc-festive="true"/, 'reduced motion stops festive animations');
  const withoutCommentsOrData = css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/url\(\s*(?:"data:[^"]*"|'data:[^']*')\s*\)/g, '');
  assert.doesNotMatch(withoutCommentsOrData, /url\(/, 'styles.css must not use relative or external url()');
});

test('Glass lens sits below Clear, for the Frosted panel only, and only when offered', () => {
  const frosted = Settings.WINDOWS.frosted.levels;
  assert.deepEqual(Settings.windowLevels('frosted'), frosted, 'not offered: the usual five');
  assert.ok(!frosted.includes('lens'), 'never in the base list');
  assert.deepEqual(Settings.windowLevels('frosted', true), ['lens', ...frosted]);
  assert.deepEqual(Settings.windowLevels('tiktok', true), Settings.WINDOWS.tiktok.levels);
  assert.deepEqual(Settings.windowLevels('boring', true), Settings.WINDOWS.boring.levels);
  assert.equal(Settings.windowLabel('lens'), 'Glass lens');
  assert.equal(Settings.windowShortLabel('lens'), 'Lens', 'fits a slot in the popup');
  assert.equal(Settings.windowShortLabel('clear'), 'Clear');
  assert.notEqual(Settings.DEFAULTS.frostedWindow, 'lens', 'opt-in');
});

test('a saved Glass lens without the glass looks like Clear, on the video and in the popup', () => {
  const rule = (level) => css.match(new RegExp(`data-ytsc-frosted-window="${level}"\\] \\{ ([^}]*) \\}`))?.[1];
  assert.ok(rule('lens'));
  assert.equal(rule('lens'), rule('clear'));
  const popup = fs.readFileSync(path.join(__dirname, '../src/popup/popup.js'), 'utf8');
  const levels = new Function(`return (${popup.match(/const FROSTED_LEVELS = (\{[^;]*\});/)[1]})`)();
  assert.deepEqual(levels.lens, levels.clear);
});
