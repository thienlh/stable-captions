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

test('abbreviations and name initials do not falsely end sentences', () => {
  for (const text of ['Dr.', 'Mr.', 'Mrs.', 'Ms.', 'Prof.', 'Mt.', 'vs.', 'e.g.', 'i.e.', '"Dr.', 'Dr.  ', 'I saw Dr.']) {
    assert.equal(TextUtils.sentenceIsComplete(text), false, text);
    assert.equal(TextUtils.pauseAfter(text), null, text);
  }
  assert.equal(TextUtils.sentenceIsComplete('Dr. Oz.'), true);
  assert.equal(TextUtils.sentenceIsComplete('Dr.!'), true);
  assert.equal(TextUtils.sentenceIsComplete('Dr.?'), true);
  assert.equal(TextUtils.sentenceIsComplete('Dr...'), true);
  assert.equal(TextUtils.sentenceIsComplete('Visit google.com.'), true);

  // Context-sensitive titles, streets, units, numbers, initials and general abbreviations.
  assert.equal(TextUtils.sentenceIsComplete('St.', 'Louis'), false);
  assert.equal(TextUtils.isBoundPrefix('St.', 'Louis'), true);
  assert.equal(TextUtils.sentenceIsComplete('St.', 'Then', 'Main'), true);
  assert.equal(TextUtils.isBoundPrefix('St.', 'Then', 'Main'), false);
  assert.equal(TextUtils.sentenceIsComplete('St.', 'near', 'Main'), false);
  assert.equal(TextUtils.isBoundPrefix('St.', 'near', 'Main'), false);

  assert.equal(TextUtils.sentenceIsComplete('Ms.', 'Smith'), false);
  assert.equal(TextUtils.isBoundPrefix('Ms.', 'Smith'), true);
  assert.equal(TextUtils.sentenceIsComplete('ms.', 'Then', '5'), true);
  assert.equal(TextUtils.isBoundPrefix('ms.', 'Then', '5'), false);
  assert.equal(TextUtils.sentenceIsComplete('MS.', 'THEN', '5'), true);
  assert.equal(TextUtils.sentenceIsComplete('ms.', 'Then', 'in'), true);

  assert.equal(TextUtils.sentenceIsComplete('No.'), true);
  assert.equal(TextUtils.sentenceIsComplete('No.', 'I'), true);
  assert.equal(TextUtils.sentenceIsComplete('No.', '1'), false);
  assert.equal(TextUtils.isBoundPrefix('No.', '1'), true);
  assert.equal(TextUtils.isBoundPrefix('No.', 'I'), false);

  assert.equal(TextUtils.sentenceIsComplete('Sen.', 'Sanders'), false);
  assert.equal(TextUtils.sentenceIsComplete('sen.', 'Nó'), true); // Vietnamese "hoa sen."
  assert.equal(TextUtils.sentenceIsComplete('est.', 'Nous'), true); // French "il est."
  assert.equal(TextUtils.sentenceIsComplete('Est.', '1995'), false);
  assert.equal(TextUtils.sentenceIsComplete('rep.', 'Good'), true);
  assert.equal(TextUtils.sentenceIsComplete('Rep.', 'Smith'), false);
  assert.equal(TextUtils.sentenceIsComplete('fig.', 'It'), true);
  assert.equal(TextUtils.sentenceIsComplete('Fig.', '1'), false);
  assert.equal(TextUtils.sentenceIsComplete('Jan.', 'Er'), true); // Name "Jan."
  assert.equal(TextUtils.sentenceIsComplete('Jan.', '5'), false);

  assert.equal(TextUtils.sentenceIsComplete('F.', 'Kennedy', 'John'), false);
  assert.equal(TextUtils.sentenceIsComplete('J.', 'K.', 'by'), false);
  assert.equal(TextUtils.sentenceIsComplete('K.', 'Rowling', 'J.'), false);
  assert.equal(TextUtils.sentenceIsComplete('T.', 'rex', 'A'), false);
  assert.equal(TextUtils.sentenceIsComplete('E.', 'coli', 'some'), false);
  assert.equal(TextUtils.sentenceIsComplete('I.', 'i', 'War'), true);
  assert.equal(TextUtils.sentenceIsComplete('I.', 'was', 'War'), true);
  assert.equal(TextUtils.sentenceIsComplete('A.', 'Mom', 'an'), true);
  assert.equal(TextUtils.sentenceIsComplete('A.', 'today', 'an'), true);
  assert.equal(TextUtils.sentenceIsComplete('B.', 'Now', 'Plan'), true);
  assert.equal(TextUtils.sentenceIsComplete('C.', 'Doctors', 'Vitamin'), true);

  assert.equal(TextUtils.sentenceIsComplete('U.S.', 'economy'), false);
  assert.equal(TextUtils.sentenceIsComplete('U.S.', 'Senate'), false);
  assert.equal(TextUtils.sentenceIsComplete('U.S.', 'Then'), true);
  assert.equal(TextUtils.sentenceIsComplete('p.m.', 'today'), false);
  assert.equal(TextUtils.sentenceIsComplete('p.m.', 'EST'), false);
  assert.equal(TextUtils.sentenceIsComplete('p.m.', 'Then'), true);
  assert.equal(TextUtils.sentenceIsComplete('P.M.', 'WE'), true);
  assert.equal(TextUtils.sentenceIsComplete('P.M.', 'THEN'), true);
});

test('overlapSize measures rolling suffix/prefix overlap case- and punctuation-insensitively', () => {
  const m = new RollingTextMerger();
  assert.equal(m.overlapSize(['Was', 'bedeutet'], ['Was', 'bedeutet', 'dieses', 'Wort?']), 2);
  assert.equal(m.overlapSize(['Wir', 'lernen'], ['Lernen,', 'Deutsch.']), 1);
  assert.equal(m.overlapSize(['Hallo', 'Welt'], ['Wie', 'geht', 'es?']), 0);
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
