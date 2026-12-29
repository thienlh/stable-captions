const test = require('node:test');
const assert = require('node:assert/strict');
require('../src/core/text-utils.js');
require('../src/core/rolling-merger.js');

const { TextUtils, RollingTextMerger } = globalThis.YTSC;

test('normalize strips zero-width chars and collapses whitespace', () => {
  assert.equal(TextUtils.normalize('  hello\u200b  world \n '), 'hello world');
});

test('comparableWord ignores case and edge punctuation', () => {
  assert.equal(TextUtils.comparableWord('"Hello!"'), 'hello');
  assert.equal(TextUtils.comparableWord('Wort?'), 'wort');
});

test('sentenceIsComplete detects terminal punctuation', () => {
  assert.equal(TextUtils.sentenceIsComplete('Das ist gut.'), true);
  assert.equal(TextUtils.sentenceIsComplete('Was bedeutet das?'), true);
  assert.equal(TextUtils.sentenceIsComplete('noch nicht fertig'), false);
});

test('overlapSize measures rolling suffix/prefix overlap case- and punctuation-insensitively', () => {
  const m = new RollingTextMerger();
  assert.equal(m.overlapSize(['Was', 'bedeutet'], ['Was', 'bedeutet', 'dieses', 'Wort?']), 2);
  assert.equal(m.overlapSize(['Wir', 'lernen'], ['Lernen,', 'Deutsch.']), 1);
  assert.equal(m.overlapSize(['Hallo', 'Welt'], ['Wie', 'geht', 'es?']), 0);
});

test('overlapSize handles empty, one-word, and shorter suffix/prefix matches', () => {
  const merger = new RollingTextMerger();
  const cases = [
    { previous: [], next: ['word'], expected: 0 },
    { previous: ['word'], next: [], expected: 0 },
    { previous: ['same'], next: ['same'], expected: 1 },
    { previous: ['same'], next: ['different'], expected: 0 },
    { previous: ['one', 'two', 'three'], next: ['two', 'three', 'four'], expected: 2 },
    { previous: ['one', 'two', 'three'], next: ['three', 'two', 'one'], expected: 1 },
  ];

  for (const { previous, next, expected } of cases) {
    assert.equal(merger.overlapSize(previous, next), expected);
  }
});

test('splitWords attaches stray punctuation to its word', () => {
  assert.deepEqual(TextUtils.splitWords('hello , world !'), ['hello,', 'world!']);
  assert.deepEqual(TextUtils.splitWords('« Bonjour » ? ¿ Qué ?'), ['«Bonjour»?', '¿Qué?']);
  assert.deepEqual(TextUtils.splitWords('wait ... ( really ) .'), ['wait...', '(really).']);
});

test('splitWords keeps dashes, symbols and bare quotes as tokens', () => {
  assert.deepEqual(TextUtils.splitWords('rock & roll — yes " no'), ['rock', '&', 'roll', '—', 'yes', '"', 'no']);
  assert.deepEqual(TextUtils.splitWords(', then'), [',', 'then']);
  assert.deepEqual(TextUtils.splitWords('so ('), ['so', '(']);
});

test('pauseAfter knows Latin, full-width and Arabic sentence and clause marks', () => {
  for (const text of ['end.', 'end?', 'end!"', 'end…', '结束。', '结束？）', 'نهاية؟']) {
    assert.equal(TextUtils.pauseAfter(text), 'sentence', text);
  }
  for (const text of ['and,', 'and;', 'and:', '然后，', '然后、', 'ثم،', 'ثم؛']) {
    assert.equal(TextUtils.pauseAfter(text), 'clause', text);
  }
  assert.equal(TextUtils.pauseAfter('word'), null);
});

test('splitWords folds a spaced Arabic comma or question mark into the word before it', () => {
  assert.deepEqual(TextUtils.splitWords('مرحبا ، كيف حالك ؟'), ['مرحبا،', 'كيف', 'حالك؟']);
});

test('splitWords separates sound tags ASR glued together', () => {
  assert.deepEqual(TextUtils.splitWords('Tan đêm [âm nhạc][ca hát] nay'), ['Tan', 'đêm', '[âm', 'nhạc]', '[ca', 'hát]', 'nay']);
});

test('splitWords keeps brackets inside an ordinary word', () => {
  assert.deepEqual(TextUtils.splitWords('Read matrix[row][column] now'), ['Read', 'matrix[row][column]', 'now']);
  assert.deepEqual(TextUtils.splitWords('[a][b][c]'), ['[a]', '[b]', '[c]']);
});

test('splitUnspaced finds words in unspaced scripts and leaves everything else whole', () => {
  for (const text of ['「編集者」っていうのは、本を作る人ですね。', '今天我们学习中文，然后休息。', 'วันนี้อากาศดีมาก', 'iPhoneを買った！']) {
    const parts = TextUtils.splitUnspaced(text);
    assert.ok(parts.length > 2, parts.join('|'));
    assert.equal(parts.join(''), text);
    assert.ok(parts.every((p) => /[\p{L}\p{N}]/u.test(p)), `marks stay on a word: ${parts.join('|')}`);
  }
  for (const text of ['hello', "don't", '오늘은', '[音楽]', '♪']) assert.deepEqual(TextUtils.splitUnspaced(text), [text]);
});
