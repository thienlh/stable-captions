const test = require('node:test');
const assert = require('node:assert/strict');
require('../src/core/text-utils.js');
require('../src/core/rolling-merger.js');
require('../src/core/chunker.js');
require('../src/content/live-source.js');

const { LiveWordDiff, LiveChunker } = globalThis.YTSC;

test('live diff returns only newly spoken words from rolling windows', () => {
  const d = new LiveWordDiff();
  assert.deepEqual(d.push('Was'), ['Was']);
  assert.deepEqual(d.push('Was bedeutet'), ['bedeutet']);
  assert.deepEqual(d.push('Was bedeutet dieses Wort?'), ['dieses', 'Wort?']);
});

test('live diff handles a scrolled-off row and new text in one snapshot', () => {
  const d = new LiveWordDiff();
  d.push('row one words row two');
  assert.deepEqual(d.push('row two and more'), ['and', 'more']);
});

test('live diff ignores partial re-renders and last-word corrections', () => {
  const d = new LiveWordDiff();
  d.push('wir lernen das Wort');
  assert.deepEqual(d.push('wir lernen'), []); // half-rendered snapshot
  assert.deepEqual(d.push('wir lernen das Worte heute'), ['heute']);
});

test('live chunker emits whole chunks only, capped in size', () => {
  const c = new LiveChunker({ maxWords: 4 });
  assert.deepEqual(c.push(['one', 'two', 'three'], 0), []);
  const closed = c.push(['four', 'five'], 100);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].text, 'one two three four');
  assert.equal(c.flush().text, 'five');
  assert.equal(c.flush(), null);
});

test('live chunks are a little longer for Boring and follow a style change', () => {
  const words = 'one two three four five six seven'.split(' ');
  assert.equal(new LiveChunker().push(words, 0)[0].text, 'one two three four five');
  const live = new LiveChunker({ style: 'boring' });
  assert.equal(live.push(words, 0)[0].text, 'one two three four five six');
  live.setStyle('frosted');
  assert.deepEqual(live.push(['eight', 'nine', 'ten', 'eleven', 'twelve'], 0).map((c) => c.text), ['seven eight nine ten eleven']);
  assert.equal(live.flush().text, 'twelve');
});

test('live chunker closes at sentence end', () => {
  const c = new LiveChunker();
  const closed = c.push(['Das', 'ist', 'fertig.', 'Und'], 0);
  assert.deepEqual(closed.map((x) => x.text), ['Das ist fertig.']);
});

test('live chunker keeps titles like Dr. Oz in the same chunk', () => {
  const mid = new LiveChunker();
  assert.deepEqual(mid.push(['I', 'watched', 'Dr.', 'Oz', 'today.'], 0).map((x) => x.text), ['I watched Dr. Oz today.']);

  const edge = new LiveChunker(); // 5-word live cap: "Dr." lands at word 5
  assert.deepEqual(
    edge.push(['I', 'went', 'to', 'see', 'Dr.', 'Oz', 'today.'], 0).map((x) => x.text),
    ['I went to see', 'Dr. Oz today.']
  );

  // Ambiguous periods evaluate with the next word both within one push and across pushes.
  assert.deepEqual(
    new LiveChunker().push(['At', '5', 'p.m.', 'Then', 'what?'], 0).map((x) => x.text),
    ['At 5 p.m.', 'Then what?']
  );
  const acrossPm = new LiveChunker();
  assert.deepEqual(acrossPm.push(['At', '5', 'p.m.'], 0), []);
  assert.deepEqual(acrossPm.push(['Then', 'what?'], 100).map((x) => x.text), ['At 5 p.m.', 'Then what?']);

  assert.deepEqual(
    new LiveChunker().push(['No.', '1', 'fan.'], 0).map((x) => x.text),
    ['No. 1 fan.']
  );
  const acrossNo = new LiveChunker();
  assert.deepEqual(acrossNo.push(['No.'], 0), []);
  assert.deepEqual(acrossNo.push(['1', 'fan.'], 100).map((x) => x.text), ['No. 1 fan.']);

  assert.deepEqual(
    new LiveChunker().push(['John', 'F.', 'Kennedy', 'spoke.'], 0).map((x) => x.text),
    ['John F. Kennedy spoke.']
  );
  const acrossInitial = new LiveChunker();
  assert.deepEqual(acrossInitial.push(['John', 'F.'], 0), []);
  assert.deepEqual(acrossInitial.push(['Kennedy', 'spoke.'], 100).map((x) => x.text), ['John F. Kennedy spoke.']);

  const acrossStreet = new LiveChunker();
  assert.deepEqual(acrossStreet.push(['Meet', 'me', 'on', 'Main', 'St.'], 0), []);
  assert.deepEqual(acrossStreet.push(['Then', 'go.'], 100).map((x) => x.text), ['Meet me on Main St.', 'Then go.']);

  const acrossSaint = new LiveChunker();
  assert.deepEqual(acrossSaint.push(['I', 'went', 'to', 'visit', 'St.'], 0), []);
  assert.deepEqual(acrossSaint.push(['Louis', 'today.'], 100).map((x) => x.text), ['I went to visit', 'St. Louis today.']);
});

test('live chunks keep a "[…]" sound tag whole, so clean verbatim can drop it', () => {
  const live = new LiveChunker(); // five words a chunk
  const chunks = live.push('one two three four [âm nhạc] Hello'.split(' '), 0);
  assert.deepEqual(chunks.map((c) => c.text), ['one two three four [âm nhạc]']);
  assert.equal(live.flush().text, 'Hello');
  const unclosed = new LiveChunker({ maxWords: 3 });
  const words = '[one two three four five six seven eight'.split(' ');
  assert.ok(unclosed.push(words, 0).length, 'an unclosed "[" does not hold chunks back forever');
});

test('live speaker markers split turns and never become words or empty chunks', () => {
  const live = new LiveChunker();
  const closed = live.push(['hello', '>>', '>>', 'Um,', 'she', 'knows.'], 0);
  assert.deepEqual(closed.map(c => c.text), ['hello', '>> Um, she knows.']);
  assert.equal(closed[1].words[0].speakerStart, true);
  assert.deepEqual(live.push(['>>'], 10), []);
  assert.equal(live.flush(), null);
  assert.equal(live.push(['Bye.'], 20)[0].words[0].speakerStart, true);
});

test('live diff preserves new short turns instead of treating markers as stable speech', () => {
  for (const next of ['>> Hi', '>> Hello there']) {
    const d = new LiveWordDiff();
    assert.deepEqual(d.push('>> Um'), ['>>', 'Um']);
    assert.deepEqual(d.push(next), next.split(' '));
    assert.deepEqual(d.push(`${next} again`), ['again']);
  }
});

test('live diff still recognizes growing turns and corrections with a real speech prefix', () => {
  const d = new LiveWordDiff();
  assert.deepEqual(d.push('>> Was'), ['>>', 'Was']);
  assert.deepEqual(d.push('>> Was bedeutet'), ['bedeutet']);
  assert.deepEqual(d.push('>> Was bedeutet dieses Wort'), ['dieses', 'Wort']);
  assert.deepEqual(d.push('>> Was bedeutet dieses Worte heute'), ['heute']);
});

test('live short-turn delivery reaches the chunker with its speaker marker', () => {
  const diff = new LiveWordDiff();
  const chunker = new LiveChunker();
  chunker.push(diff.push('>> Um'), 0);
  assert.equal(chunker.flush().text, '>> Um');
  chunker.push(diff.push('>> Hi'), 1000);
  assert.equal(chunker.flush().text, '>> Hi');
});
