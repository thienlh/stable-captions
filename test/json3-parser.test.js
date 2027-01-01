const test = require('node:test');
const assert = require('node:assert/strict');
require('../src/core/text-utils.js');
require('../src/core/rolling-merger.js');
require('../src/core/json3-parser.js');
require('../src/core/cue-lookup.js');

const { Json3Parser } = globalThis.YTSC;
const { cueAtTime } = globalThis.YTSC;

test('parseWords ignores empty and malformed caption payloads', () => {
  const parser = new Json3Parser();
  assert.deepEqual(parser.parseWords({ events: [] }), []);
  assert.deepEqual(parser.parseWords({ events: [{ tStartMs: 10, segs: [{ utf8: '  ' }] }] }), []);
  assert.deepEqual(parser.parseWords({}), []);
});

test('cueAtTime finds active cues with half-open [startMs, endMs) boundaries', () => {
  const cues = [
    { startMs: 0, endMs: 2100, text: 'Wir sprechen Deutsch.', index: 0 },
    { startMs: 2500, endMs: 3500, text: 'Danach.', index: 1 },
  ];
  assert.equal(cueAtTime(cues, 0)?.text, 'Wir sprechen Deutsch.');
  assert.equal(cueAtTime(cues, 2099)?.index, 0);
  assert.equal(cueAtTime(cues, 2100), null);
  assert.equal(cueAtTime(cues, 2500)?.index, 1);
  assert.equal(cueAtTime(cues, 3500), null);
});

test('parseWords folds punctuation segs into the neighbouring word', () => {
  const words = new Json3Parser().parseWords({
    events: [
      {
        tStartMs: 0,
        dDurationMs: 2000,
        segs: [
          { utf8: 'hello' },
          { utf8: ' ,', tOffsetMs: 300 },
          { utf8: ' world', tOffsetMs: 400 },
          { utf8: ' !', tOffsetMs: 800 },
        ],
      },
    ],
  });
  assert.deepEqual(
    words.map((w) => [w.text, w.startMs, w.endMs]),
    [['hello,', 0, 300], ['world!', 400, 800]]
  );
});

test('parseWords drops a replay with the same speech times even when punctuation segs split differently', () => {
  const words = new Json3Parser().parseWords({
    events: [
      { tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: 'hello ,' }, { utf8: ' world', tOffsetMs: 400 }] },
      {
        tStartMs: 0,
        dDurationMs: 2000,
        segs: [
          { utf8: 'hello' },
          { utf8: ' ,', tOffsetMs: 100 },
          { utf8: ' world', tOffsetMs: 400 },
          { utf8: ' again', tOffsetMs: 1400 },
        ],
      },
    ],
  });
  assert.deepEqual(words.map((w) => w.text), ['hello,', 'world', 'again']);
  assert.equal(words[2].startMs, 1400);
});

test('parseWords keeps word order when untimed two-line ASR blocks overlap the next block', () => {
  // YouTube ASR (Nov 2026): one seg per two-line block, no word offsets, and
  // each block stays up seconds after the next one starts.
  const words = new Json3Parser().parseWords({
    events: [
      { tStartMs: 0, id: 1, wpWinPosId: 2, wsWinStyleId: 1 },
      {
        tStartMs: 2879,
        dDurationMs: 6401,
        wWinId: 1,
        segs: [{ utf8: 'So Oliver, we\'re recording a video right\nnow just a day or two before the release', acAsrConf: 0 }],
      },
      {
        tStartMs: 7520,
        dDurationMs: 4880,
        wWinId: 1,
        segs: [{ utf8: 'of Grand Theft Auto 6. We\'ve been\nplaying it. We have a lot of opinions to', acAsrConf: 0 }],
      },
      {
        tStartMs: 11280,
        dDurationMs: 5200,
        wWinId: 1,
        segs: [{ utf8: 'share today, which we\'re going to get\ninto, but I wanted to ask you first,', acAsrConf: 0 }],
      },
    ],
  });
  assert.equal(
    words.map((w) => w.text).join(' '),
    'So Oliver, we\'re recording a video right now just a day or two before the release ' +
      'of Grand Theft Auto 6. We\'ve been playing it. We have a lot of opinions to ' +
      'share today, which we\'re going to get into, but I wanted to ask you first,'
  );
  const release = words.find((w) => w.text === 'release');
  assert.ok(release.endMs <= 7520, 'a block\'s words end before the next block starts');
  assert.equal(words.find((w) => w.text === 'of').startMs, 7520);
  assert.ok(words.every((w) => !w.lineBreak), 'formatted newlines are not kept as lines');
});

test('an untimed block runs until the next block says a word, not until it starts', () => {
  const words = new Json3Parser().parseWords({
    events: [
      { tStartMs: 0, dDurationMs: 2400, segs: [{ utf8: 'first cue here\nsecond line' }] },
      { tStartMs: 500, dDurationMs: 3000, segs: [{ utf8: 'later', tOffsetMs: 2500 }, { utf8: ' words', tOffsetMs: 2800 }] },
    ],
  });
  assert.equal(words.find((w) => w.text === 'line').endMs, 2400);
  assert.equal(words.find((w) => w.text === 'later').startMs, 3000);
});

test('a repeated window does not cut the block it repeats short', () => {
  const line = 'a lyric line here\nand another one';
  const words = new Json3Parser().parseWords({
    events: [
      { tStartMs: 0, dDurationMs: 4000, segs: [{ utf8: line }] },
      { tStartMs: 500, dDurationMs: 3500, segs: [{ utf8: line }] },
    ],
  });
  assert.deepEqual(words.map((w) => w.text), ['a', 'lyric', 'line', 'here', 'and', 'another', 'one']);
  assert.equal(words.at(-1).endMs, 4000);
});

test('a block in another caption window does not cut an untimed block short', () => {
  const words = new Json3Parser().parseWords({
    events: [
      { tStartMs: 0, dDurationMs: 6000, wWinId: 1, segs: [{ utf8: 'a six second lyric\nthat keeps on going' }] },
      { tStartMs: 1000, dDurationMs: 500, wWinId: 2, segs: [{ utf8: '[bell]' }] },
    ],
  });
  assert.equal(words.find((w) => w.text === 'going').endMs, 6000);
});

test('a two-line ASR block starts its second line when the previous block leaves', () => {
  // YouTube ASR (Nov 2026, `exp=xpe`): no word offsets, but a block stays up
  // until the next block's second line is said. Word-timed ASR of the same talk
  // has "conference," at 27320 and "I" at 30400.
  const words = new Json3Parser().parseWords({
    events: [
      { tStartMs: 0, dDurationMs: 354800, id: 1, wpWinPosId: 1, wsWinStyleId: 1 },
      { tStartMs: 19560, dDurationMs: 7760, wWinId: 1, segs: [{ utf8: 'Hear that?\nThat\'s nothing.' }] },
      {
        tStartMs: 24840,
        dDurationMs: 5560,
        wWinId: 1,
        segs: [{ utf8: 'Which is what I, as a speaker at today\'s\nconference,' }],
      },
      { tStartMs: 28520, dDurationMs: 5280, wWinId: 1, segs: [{ utf8: 'have for you all.\nI have nothing.' }] },
    ],
  }, { asr: true });
  const at = (text) => words.find((w) => w.text === text).startMs;
  assert.equal(at('conference,'), 27320);
  assert.equal(at('I'), 30400);
  assert.ok(words.find((w) => w.text === 'today\'s').endMs <= 27320, 'the first line ends where the second starts');
  // The first block has no previous block, so it is spread as one span.
  assert.ok(at('That\'s') > 19560 && at('That\'s') < 24840);
});

test('only an untimed block in the same window marks when the second line starts', () => {
  const secondLine = (events) =>
    new Json3Parser().parseWords({ events }, { asr: true }).find((w) => w.text === 'second').startMs;
  const block = { tStartMs: 1000, dDurationMs: 4000, wWinId: 1, segs: [{ utf8: 'first line\nsecond line' }] };
  assert.equal(secondLine([{ tStartMs: 0, dDurationMs: 3000, wWinId: 1, segs: [{ utf8: 'before' }] }, block]), 3000);
  const otherWindow = { tStartMs: 0, dDurationMs: 3000, wWinId: 2, segs: [{ utf8: 'before' }] };
  assert.notEqual(secondLine([otherWindow, block]), 3000);
  const timed = { tStartMs: 0, dDurationMs: 3000, wWinId: 1, segs: [{ utf8: 'timed' }, { utf8: ' words', tOffsetMs: 500 }] };
  assert.notEqual(secondLine([timed, block]), 3000);
});

test('untimed words leave room for the pause after a sentence end', () => {
  const words = new Json3Parser().parseWords({
    events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'Stop. Then go on' }] }],
  });
  const then = words.find((w) => w.text === 'Then');
  const go = words.find((w) => w.text === 'go');
  // "Stop." takes its length plus the pause; "Then" takes its length plus a word gap.
  assert.ok(then.startMs - 0 > 2 * (go.startMs - then.startMs), 'the pause follows "Stop."');
});

test('overlapping manual cues do not time their second line from the previous cue', () => {
  // Manual cues don't roll up: the previous one ending says nothing about the next one's lines.
  const events = [
    { tStartMs: 0, dDurationMs: 1100, segs: [{ utf8: 'previous cue' }] },
    { tStartMs: 1000, dDurationMs: 4000, segs: [{ utf8: 'one two three four\nfive six seven eight' }] },
  ];
  const words = new Json3Parser().parseWords({ events });
  const at = (text) => words.find((w) => w.text === text).startMs;
  assert.ok(at('four') > 2000, 'the first line is not squeezed into 100 ms');
  assert.ok(at('five') > 2500, 'the second line starts partway through the cue');
});

test('Arabic and full-width marks leave room for a pause like Latin ones', () => {
  const gapAfter = (text) => {
    const words = new Json3Parser().parseWords({
      events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: `${text} bb cc` }] }],
    });
    return words[1].startMs - words[0].startMs;
  };
  const plain = gapAfter('aa');
  for (const text of ['aa،', 'aa؛', 'aa，', 'aa、', 'aa；']) assert.ok(gapAfter(text) > plain, `${text} is a clause pause`);
  for (const text of ['aa؟', 'aa。', 'aa！', 'aa？']) assert.ok(gapAfter(text) > gapAfter('aa،'), `${text} is a sentence pause`);
});

test('ASR without word offsets is still eligible for cleaning and retains speaker metadata', () => {
  const words = new Json3Parser().parseWords({ events: [
    { tStartMs: 0, dDurationMs: 1200, segs: [{ utf8: 'Um hello', isSpeakerChange: 1 }] },
    { tStartMs: 1200, dDurationMs: 1200, segs: [{ utf8: '>> I I think' }] },
  ] }, { asr: true });
  assert.equal(words[0].speakerStart, true);
  assert.equal(words.find(w => w.startMs === 1200).speakerStart, true);
  assert.ok(words.every(w => !w.estimated && w.text !== '>>'));
});

test('matching words in different caption windows are independent speech', () => {
  const events = [1, 2].map(wWinId => ({
    tStartMs: 0, dDurationMs: 1000, wWinId,
    segs: [{ utf8: 'hello' }, { utf8: ' world', tOffsetMs: 400 }],
  }));
  const words = new Json3Parser().parseWords({ events }, { asr: true });
  assert.equal(words.filter(w => w.text === 'hello').length, 2);
  assert.equal(words.filter(w => w.text === 'world').length, 2);
});

test('a timed replay can grow from one word without duplicating it', () => {
  const words = new Json3Parser().parseWords({ events: [
    { tStartMs: 1000, dDurationMs: 1000, segs: [{ utf8: 'Hello' }] },
    { tStartMs: 1000, dDurationMs: 2000, segs: [{ utf8: 'Hello' }, { utf8: ' world', tOffsetMs: 500 }] },
  ] }, { asr: true });
  assert.deepEqual(words.map(w => [w.text, w.startMs]), [['Hello', 1000], ['world', 1500]]);
});

test('untimed growing windows retain one speaker marker, including formatted windows', () => {
  const { TextUtils } = globalThis.YTSC;
  for (const lines of [
    ['>> Was', '>> Was bedeutet', '>> Was bedeutet dieses Wort?'],
    ['>> Was\nbedeutet', '>> Was bedeutet\ndieses Wort?'],
  ]) {
    const events = lines.map((utf8, i) => ({ tStartMs: i * 500, dDurationMs: 2000, segs: [{ utf8 }] }));
    const words = new Json3Parser().parseWords({ events }, { asr: true });
    assert.equal(TextUtils.captionText(words), '>> Was bedeutet dieses Wort?');
    assert.equal(words.filter(w => w.speakerStart).length, 1);
  }
});

test('a completed or non-overlapping speaker turn is not a growing window', () => {
  const { TextUtils } = globalThis.YTSC;
  for (const [first, nextStart, expected] of [
    ['>> Yes.', 500, '>> Yes. >> Yes. indeed'],
    ['>> Yes', 2000, '>> Yes >> Yes indeed'],
    ['Yes', 500, 'Yes >> Yes indeed'],
  ]) {
    const next = first.replace(/^>> /, '');
    const words = new Json3Parser().parseWords({ events: [
      { tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: first }] },
      { tStartMs: nextStart, dDurationMs: 1000, segs: [{ utf8: `>> ${next} indeed` }] },
    ] }, { asr: true });
    assert.equal(TextUtils.captionText(words), expected);
  }
});

test('standalone and trailing speaker markers survive across events in the same window', () => {
  for (const segs of [
    [{ utf8: '>>' }],
    [{ utf8: 'bye.' }, { utf8: ' >>', tOffsetMs: 500 }],
    [{ utf8: '', isSpeakerChange: 1 }],
    [{ utf8: '\n', isSpeakerChange: 1 }],
  ]) {
    const events = [
      { tStartMs: 0, dDurationMs: 1000, wWinId: 1, aAppend: 1, segs },
      { tStartMs: 1000, dDurationMs: 1000, wWinId: 2, segs: [{ utf8: 'Elsewhere' }] },
      { tStartMs: 2000, dDurationMs: 1000, wWinId: 1, segs: [{ utf8: 'Hello' }] },
    ];
    const snapshot = structuredClone(events);
    const words = new Json3Parser().parseWords({ events }, { asr: true });
    assert.equal(words.find(w => w.text === 'Hello').speakerStart, true);
    assert.equal(words.find(w => w.text === 'Elsewhere').speakerStart, undefined);
    assert.equal(words.find(w => w.text === 'Hello').startMs, 2000, 'a marker must not move speech into an earlier event');
    assert.ok(words.every(w => w.text !== '>>'));
    assert.deepEqual(events, snapshot);
  }
});

test('speaker flags on leading whitespace or later untimed segments are preserved', () => {
  const { TextUtils } = globalThis.YTSC;
  for (const segs of [
    [{ utf8: ' ' }, { utf8: 'Hello', isSpeakerChange: 1 }],
    [{ utf8: '\n', isSpeakerChange: 1 }, { utf8: 'Hello' }],
    [{ utf8: 'Bye. ' }, { utf8: 'Hello', isSpeakerChange: 1 }],
  ]) {
    const words = new Json3Parser().parseWords({ events: [{ tStartMs: 0, dDurationMs: 1000, segs }] }, { asr: true });
    assert.equal(words.find(w => w.text === 'Hello').speakerStart, true);
    assert.ok(TextUtils.captionText(words).endsWith('>> Hello'));
  }
});

test('a separately carried marker starts a new turn even when its text extends the old one', () => {
  const words = new Json3Parser().parseWords({ events: [
    { tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: '>> Was' }] },
    { tStartMs: 400, dDurationMs: 100, segs: [{ utf8: '>>' }] },
    { tStartMs: 500, dDurationMs: 1000, segs: [{ utf8: 'Was bedeutet' }] },
  ] }, { asr: true });
  assert.equal(globalThis.YTSC.TextUtils.captionText(words), '>> Was >> Was bedeutet');
});

test('a timed multi-word sound tag stays one token and does not straddle the next event', () => {
  // Real ASR (vi): the tag is the event's last seg, so it spans the whole 4.8 s
  // display time, while the next event's speech starts 0.8 s later.
  const words = new Json3Parser().parseWords({
    events: [
      { tStartMs: 20700, dDurationMs: 4845, wWinId: 1, segs: [{ utf8: '>> Đừng' }, { utf8: ' [ca hát]', tOffsetMs: 260 }] },
      { tStartMs: 21500, dDurationMs: 6300, wWinId: 1, segs: [{ utf8: 'khóc,' }, { utf8: ' đừng', tOffsetMs: 1400 }, { utf8: ' buồn', tOffsetMs: 1700 }] },
      { tStartMs: 30800, dDurationMs: 5100, wWinId: 1, segs: [{ utf8: 'Tan' }, { utf8: ' [âm nhạc][ca hát]', tOffsetMs: 640 }, { utf8: ' nay', tOffsetMs: 900 }] },
    ],
  }, { asr: true });
  assert.deepEqual(words.map((w) => w.text), ['Đừng', '[ca hát]', 'khóc,', 'đừng', 'buồn', 'Tan', '[âm nhạc]', '[ca hát]', 'nay']);
});

test('sound tag grouping leaves speaker changes, rolling windows and manual lines alone', () => {
  const text = (words) => words.map((w) => `${w.speakerStart ? '>> ' : ''}${w.text}`).join(' ');
  const parser = new Json3Parser();
  // A speaker change inside brackets is not one tag: the turn must survive.
  assert.equal(text(parser.parseWords({ events: [
    { tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: '[crowd ' }, { utf8: 'cheering] Hello', isSpeakerChange: true }] },
  ] })), '[crowd >> cheering] Hello');
  // A window that grows through a tag still overlaps word by word.
  assert.equal(text(parser.parseWords({ events: [
    { tStartMs: 0, dDurationMs: 1000, wWinId: 1, segs: [{ utf8: 'Listen [crowd' }] },
    { tStartMs: 1000, dDurationMs: 1500, wWinId: 1, segs: [{ utf8: 'Listen [crowd cheering] now' }] },
  ] }, { asr: true })), 'Listen [crowd cheering] now');
  // "[soft music]" is a two-word line, so this is a manual track and "Ah" is sung.
  const manual = parser.parseWords({ events: [
    { tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: '[soft music]' }] },
    { tStartMs: 2000, dDurationMs: 2000, segs: [{ utf8: 'Ah' }] },
    { tStartMs: 4000, dDurationMs: 2000, segs: [{ utf8: 'Stay' }] },
  ] });
  assert.ok(manual.every((w) => w.estimated));
});

test('a sound tag timed across segs lasts until its last word ends', () => {
  const words = new Json3Parser().parseWords({ events: [
    { tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: '[âm' }, { utf8: ' nhạc]', tOffsetMs: 1500 }, { utf8: ' Next', tOffsetMs: 2500 }] },
  ] }, { asr: true });
  assert.deepEqual(words.map((w) => [w.text, w.startMs, w.endMs]), [['[âm nhạc]', 0, 2500], ['Next', 2500, 3000]]);
  assert.ok(words.every((w) => !('lastStartMs' in w) && !('timed' in w)));
});

test('CEA-608 paint-on captions rejoin 2-char frame segs and spread word timing', () => {
  // Real broadcast roll-up shape (N4AZCk3aqZ0): 2 chars every ~33 ms (29.97 fps),
  // separated by aAppend "\n" rollup breaks with multi-second display durations.
  const segsOf = (text) => Array.from({ length: Math.ceil(text.length / 2) }, (_, i) => {
    const utf8 = text.slice(i * 2, i * 2 + 2);
    return i ? { utf8, tOffsetMs: Math.round((i * 100) / 3) } : { utf8 };
  });
  const events = [
    { tStartMs: 3069, dDurationMs: 4671, wWinId: 1, segs: segsOf(">>> THANK GOD YOU'RE BACK FROM ") },
    { tStartMs: 4904, dDurationMs: 2836, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    { tStartMs: 4971, dDurationMs: 3270, wWinId: 1, segs: segsOf('VACATION ROCHELLE.') },
    { tStartMs: 5838, dDurationMs: 2403, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    { tStartMs: 5905, dDurationMs: 3604, wWinId: 1, segs: segsOf('I AM.') },
    { tStartMs: 6800, dDurationMs: 2000, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    { tStartMs: 6900, dDurationMs: 3000, wWinId: 1, segs: segsOf('>> HELLO.') },
  ];
  const snapshot = structuredClone(events);
  const words = new Json3Parser().parseWords({ events });
  assert.deepEqual(events, snapshot);
  assert.equal(
    globalThis.YTSC.TextUtils.captionText(words),
    ">>> THANK GOD YOU'RE BACK FROM VACATION ROCHELLE. I AM. >> HELLO."
  );
  // Word timing spreads over the cue span instead of flashing through at 33 ms/pair.
  const vacation = words.find((w) => w.text === 'VACATION');
  const rochelle = words.find((w) => w.text === 'ROCHELLE.');
  assert.equal(vacation.startMs, 4971);
  assert.ok(rochelle.startMs > 5150 && rochelle.startMs < 5600, `spread start: ${rochelle.startMs}`);
  assert.equal(rochelle.endMs, 5905);
  // Even a short cue whose 2-char pairs land on spaces ("I " + "AM" + ".") spreads in a paint-on track.
  const am = words.find((w) => w.text === 'AM.');
  assert.ok(am.startMs > 6000, `short paint-on cue spreads too: ${am.startMs}`);
  // Roll-up broadcast tracks re-chunk cleanly rather than preserving 32-column wraps.
  assert.ok(words.every((w) => !w.preserveLine && !w.estimated));
  assert.equal(words.find((w) => w.text === 'HELLO.').speakerStart, true);
});

test('word-timed segs merge mid-word splits without disturbing CJK, punctuation or sound tags', () => {
  const parser = new Json3Parser();
  // Live word-timed split (contraction / curly apostrophe / live CEA-608 words).
  const split = parser.parseWords({ events: [
    {
      tStartMs: 0,
      dDurationMs: 2000,
      segs: [
        { utf8: 'I' },
        { utf8: ' don', tOffsetMs: 200 },
        { utf8: "'t", tOffsetMs: 300 },
        { utf8: ' know', tOffsetMs: 600 },
      ],
    },
    {
      tStartMs: 2000,
      dDurationMs: 2000,
      segs: [
        { utf8: 'can' },
        { utf8: '’', tOffsetMs: 200 },
        { utf8: 't', tOffsetMs: 300 },
        { utf8: ' stop', tOffsetMs: 700 },
      ],
    },
  ] }, { asr: true });
  assert.deepEqual(
    split.map((w) => [w.text, w.startMs]),
    [['I', 0], ["don't", 200], ['know', 600], ['can’t', 2000], ['stop', 2700]]
  );

  // Unspaced CJK ASR stays word-timed with its original offsets.
  const cjk = parser.parseWords({ events: [
    {
      tStartMs: 1000,
      dDurationMs: 2000,
      segs: [
        { utf8: '今日' },
        { utf8: 'は', tOffsetMs: 300 },
        { utf8: '晴れ', tOffsetMs: 600 },
      ],
    },
  ] }, { asr: true });
  assert.deepEqual(cjk.map((w) => [w.text, w.startMs]), [['今日', 1000], ['は', 1300], ['晴れ', 1600]]);

  // Trailing punctuation without space and glued sound tags keep their offsets.
  const punct = parser.parseWords({ events: [
    {
      tStartMs: 0,
      dDurationMs: 2000,
      segs: [
        { utf8: 'hello' },
        { utf8: ',', tOffsetMs: 300 },
        { utf8: ' world', tOffsetMs: 400 },
      ],
    },
    {
      tStartMs: 2000,
      dDurationMs: 2000,
      segs: [
        { utf8: '[Music]' },
        { utf8: '[Applause]', tOffsetMs: 1200 },
      ],
    },
  ] }, { asr: true });
  assert.deepEqual(
    punct.map((w) => [w.text, w.startMs, w.endMs]),
    [['hello,', 0, 300], ['world', 400, 1600], ['[Music]', 2000, 3200], ['[Applause]', 3200, 4000]]
  );
});

test('paint-on and mid-word joins preserve rollup repeats, offsets, tokens, punctuation and lyric windows', () => {
  const parser = new Json3Parser();
  const { TextUtils } = globalThis.YTSC;

  // 1. Roll-up newline resets overlap history so "WAIT" -> "\n" -> "WAIT FOR ME" keeps both.
  const repeated = parser.parseWords({ events: [
    { tStartMs: 1000, dDurationMs: 3000, wWinId: 1, segs: [{ utf8: 'WA' }, { utf8: 'IT', tOffsetMs: 33 }] },
    { tStartMs: 1900, dDurationMs: 2000, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 2000,
      dDurationMs: 3000,
      wWinId: 1,
      segs: [
        { utf8: 'WA' }, { utf8: 'IT', tOffsetMs: 33 }, { utf8: ' F', tOffsetMs: 67 },
        { utf8: 'OR', tOffsetMs: 100 }, { utf8: ' M', tOffsetMs: 133 }, { utf8: 'E', tOffsetMs: 167 },
      ],
    },
  ] });
  assert.equal(TextUtils.captionText(repeated), 'WAIT WAIT FOR ME');

  // 2. Complete tags and speaker markers never glue onto following words; opening marks keep word onset.
  const tokens = parser.parseWords({ events: [
    { tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: '[Music]' }, { utf8: 'Hello', tOffsetMs: 1200 }] },
    { tStartMs: 3000, dDurationMs: 2000, segs: [{ utf8: '>>' }, { utf8: 'Hello', tOffsetMs: 500 }] },
    { tStartMs: 5000, dDurationMs: 2000, segs: [{ utf8: '¡' }, { utf8: 'Hola!', tOffsetMs: 900 }] },
  ] }, { asr: true });
  assert.deepEqual(
    tokens.map((w) => [w.text, w.startMs, Boolean(w.speakerStart)]),
    [['[Music]', 0, false], ['Hello', 1200, false], ['Hello', 3000, true], ['¡Hola!', 5900, false]]
  );

  // 3. Fast ASR cue with a single split contraction keeps real word offsets.
  const fastAsr = parser.parseWords({ events: [
    { tStartMs: 0, dDurationMs: 4000, segs: [{ utf8: 'we' }, { utf8: ' can', tOffsetMs: 40 }, { utf8: "'t", tOffsetMs: 80 }] },
  ] }, { asr: true });
  assert.deepEqual(fastAsr.map((w) => [w.text, w.startMs]), [['we', 0], ["can't", 40]]);

  // 4. Multi-word timed segment join keeps earlier complete words inside their original segment span.
  const multiWord = parser.parseWords({ events: [
    { tStartMs: 0, dDurationMs: 4000, segs: [{ utf8: 'I ca' }, { utf8: "n't", tOffsetMs: 300 }, { utf8: ' go', tOffsetMs: 3000 }] },
  ] }, { asr: true });
  assert.deepEqual(multiWord.map((w) => w.text), ['I', "can't", 'go']);
  assert.ok(multiWord[0].endMs < 300 && multiWord[1].startMs < 300, `preserved boundary timing: ${JSON.stringify(multiWord)}`);
  assert.equal(multiWord[2].startMs, 3000);

  // 5. Paint-on event with a nonzero first tOffsetMs starts spreading from that offset.
  const latePaintOn = parser.parseWords({ events: [
    { tStartMs: 1000, dDurationMs: 3000, segs: [{ utf8: 'HE', tOffsetMs: 1500 }, { utf8: 'LL', tOffsetMs: 1533 }, { utf8: 'O!', tOffsetMs: 1567 }] },
  ] });
  assert.deepEqual(latePaintOn.map((w) => [w.text, w.startMs]), [['HELLO!', 2500]]);

  // 6. A roll-up newline in another window does not strip estimated flags from manual lyric cues.
  const lyrics = parser.parseWords({ events: [
    { tStartMs: 0, dDurationMs: 1000, wWinId: 1, segs: [{ utf8: 'come back' }] },
    { tStartMs: 1000, dDurationMs: 800, wWinId: 1, segs: [{ utf8: 'Ah' }] },
    { tStartMs: 1800, dDurationMs: 800, wWinId: 1, segs: [{ utf8: 'Stay' }] },
    { tStartMs: 500, dDurationMs: 100, wWinId: 2, aAppend: 1, segs: [{ utf8: '\n' }] },
  ] });
  assert.ok(lyrics.every((w) => w.estimated && w.preserveLine));
});

test('auto-translated ASR tracks replace synthetic uniform tOffsetMs steps with weighted spans and keep real pauses', () => {
  // Real pattern from 1PcNhNgPwhE (vi ASR -> en tlang=en): YouTube spreads [0, lastSrcOffset]
  // uniformly across fewer translated words (1110 ms and 1380 ms steps), then lingers.
  const parser = new Json3Parser();
  const words = parser.parseWords({
    events: [
      {
        tStartMs: 190,
        dDurationMs: 4380,
        wWinId: 1,
        segs: [{ utf8: 'Hello' }, { utf8: ' everyone,', tOffsetMs: 1110 }, { utf8: ' welcome', tOffsetMs: 2220 }],
      },
      { tStartMs: 2490, dDurationMs: 2080, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
      {
        tStartMs: 2500,
        dDurationMs: 3569,
        wWinId: 1,
        segs: [
          { utf8: 'back' },
          { utf8: ' to', tOffsetMs: 457 },
          { utf8: ' the', tOffsetMs: 914 },
          { utf8: ' show!', tOffsetMs: 1371 },
        ],
      },
      // Real 3.3s silence after a short translated cue whose display duration lingers for 3.1s.
      { tStartMs: 14559, dDurationMs: 5101, wWinId: 1, segs: [{ utf8: 'Standing' }, { utf8: ' in', tOffsetMs: 1380 }, { utf8: ' a', tOffsetMs: 2760 }] },
      { tStartMs: 17550, dDurationMs: 2000, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
      { tStartMs: 17560, dDurationMs: 3570, wWinId: 1, segs: [{ utf8: 'location' }, { utf8: ' here.', tOffsetMs: 300 }] },
      { tStartMs: 22000, dDurationMs: 6000, wWinId: 1, segs: [{ utf8: 'Later.' }] },
    ],
  }, { asr: true, translated: true });

  // Words inside continuous translated events stay seamless (no +1200ms/+2000ms cap gaps)
  // and follow spoken weight rather than YouTube's uniform 1110ms/1380ms steps.
  const hello = words.find((w) => w.text === 'Hello');
  const everyone = words.find((w) => w.text === 'everyone,');
  const welcome = words.find((w) => w.text === 'welcome');
  assert.equal(hello.endMs, everyone.startMs);
  assert.ok(everyone.startMs < 1100, `weighted onset instead of uniform 1300ms: ${everyone.startMs}`);
  assert.equal(everyone.endMs, welcome.startMs);
  assert.equal(welcome.endMs, 2500);

  const standing = words.find((w) => w.text === 'Standing');
  const inWord = words.find((w) => w.text === 'in');
  const aWord = words.find((w) => w.text === 'a');
  assert.equal(standing.endMs, inWord.startMs, 'no +1200ms blank gap inside continuous translated speech');
  assert.equal(inWord.endMs, aWord.startMs);
  assert.equal(aWord.endMs, 17560);

  // Real silence after "here." (last offset 300ms + 500ms tail = 18360ms) is preserved before 22000ms.
  const here = words.find((w) => w.text === 'here.');
  const later = words.find((w) => w.text === 'Later.');
  assert.equal(here.endMs, 18360);
  assert.ok(later.startMs - here.endMs >= 3000, 'real inter-event silence survives');
  // Unclipped lingering untimed event at the end still caps at +2000ms.
  assert.equal(later.endMs, 24000);
  // Translated ASR remains eligible for Disfluency cleaning (not marked manual `estimated`).
  assert.ok(words.every((w) => !w.estimated));
});

test('uploaded Japanese captions get a time for each word and stay up for the whole cue', () => {
  const words = new Json3Parser().parseWords({
    events: [
      { tStartMs: 23070, dDurationMs: 4960, segs: [{ utf8: '私は昔、編集の仕事をしていました。' }] },
      { tStartMs: 28030, dDurationMs: 4000, segs: [{ utf8: '今日は 晴れです。' }] },
    ],
  });
  const first = words.filter((w) => w.startMs < 28030);
  assert.ok(first.length > 5, `split into words: ${first.map((w) => w.text).join('|')}`);
  assert.equal(first.map((w) => w.text).join(''), '私は昔、編集の仕事をしていました。');
  assert.ok(first.slice(1).every((w, i) => w.glue && w.startMs > first[i].startMs));
  assert.equal(first.at(-1).endMs, 28030);
  assert.ok(first.every((w) => w.estimated && w.preserveLine));
  // A space the author typed is kept.
  assert.equal(globalThis.YTSC.TextUtils.captionText(words.slice(first.length)), '今日は 晴れです。');
});

test('Japanese lines that only open alike are not a rolling window', () => {
  const words = new Json3Parser().parseWords({
    events: ['今日は', '今日は晴れ'].map((utf8, i) => ({ tStartMs: i * 2000, dDurationMs: 2000, segs: [{ utf8 }] })),
  });
  assert.equal(words.filter((w) => w.startMs >= 2000).map((w) => w.text).join(''), '今日は晴れ');
});

test('auto-generated Japanese reads without spaces, within and across events', () => {
  const words = new Json3Parser().parseWords({
    events: [
      { tStartMs: 0, dDurationMs: 2000, wWinId: 1, segs: [{ utf8: '文化' }, { utf8: 'に', tOffsetMs: 300 }, { utf8: 'つい', tOffsetMs: 500 }, { utf8: 'て', tOffsetMs: 700 }] },
      { tStartMs: 900, dDurationMs: 2000, wWinId: 1, segs: [{ utf8: '紹介' }, { utf8: 'し', tOffsetMs: 300 }, { utf8: 'ます', tOffsetMs: 500 }, { utf8: '。', tOffsetMs: 700 }] },
    ],
  }, { asr: true });
  assert.equal(globalThis.YTSC.TextUtils.captionText(words), '文化について紹介します。');
  assert.deepEqual(words.map((w) => w.startMs), [0, 300, 500, 700, 900, 1200, 1400]);
});

test('a formatted cue that only opens like the previous one keeps its whole text', () => {
  const words = new Json3Parser().parseWords({
    events: ['こんにちは\n今日は', 'こんにちは\n今日は晴れです。'].map((utf8, i) => ({ tStartMs: i * 2000, dDurationMs: 2000, segs: [{ utf8 }] })),
  });
  assert.equal(words.filter((w) => w.startMs >= 2000).map((w) => w.text).join(''), 'こんにちは今日は晴れです。');
  // Whole lines carried over from the previous window are still dropped.
  const rolled = new Json3Parser().parseWords({
    events: ['今日は\n晴れです', '今日は\n晴れです\n明日は雨'].map((utf8, i) => ({ tStartMs: i * 2000, dDurationMs: 2000, segs: [{ utf8 }] })),
  });
  assert.equal(rolled.map((w) => w.text).join(''), '今日は晴れです明日は雨');
});

test('pieces of an unspaced line do not count as spaces against the preserved line length', () => {
  const utf8 = 'วันนี้อากาศดีมาก เราจะไปเที่ยวกันที่สวนสาธารณะตอนเย็น';
  assert.ok(utf8.length <= 64);
  const words = new Json3Parser().parseWords({ events: [{ tStartMs: 0, dDurationMs: 5000, segs: [{ utf8 }] }] });
  assert.ok(words.length + utf8.length > 64, 'enough pieces to matter');
  assert.ok(words.every((w) => w.preserveLine));
});

test('ASR events keep an explicit space at their boundary', () => {
  const text = (...lines) => globalThis.YTSC.TextUtils.captionText(new Json3Parser().parseWords({
    events: lines.map((utf8, i) => ({ tStartMs: i * 300, dDurationMs: 300, segs: [{ utf8 }] })),
  }, { asr: true }));
  assert.equal(text('你好', ' world'), '你好 world');
  assert.equal(text('你好 ', 'world'), '你好 world');
  assert.equal(text('你好', '世界'), '你好世界');
  assert.equal(text('你好\n世界'), '你好世界');
  assert.equal(text('你好\n world'), '你好 world');
  // A replayed word is dropped, but the space after it is not.
  const timed = (startMs, segs) => ({ tStartMs: startMs, dDurationMs: 2000, wWinId: 1, segs });
  const replay = new Json3Parser().parseWords({ events: [
    timed(0, [{ utf8: '我' }, { utf8: '你好', tOffsetMs: 300 }]),
    timed(300, [{ utf8: '你好' }, { utf8: ' world', tOffsetMs: 400 }]),
  ] }, { asr: true });
  assert.equal(globalThis.YTSC.TextUtils.captionText(replay), '我你好 world');
});

test('ASR pre-pause shifted tail words anchored 1000 ms before the next utterance are pulled back to their sentence', () => {
  const parser = new Json3Parser();
  // Real unpunctuated YouTube ASR shape (fa6piXJo-3s): "disgusting" belongs to
  // "no it's" before a long pause, but YouTube anchors it at nextStart - 1000 ms.
  const words = parser.parseWords({
    events: [
      {
        tStartMs: 425720,
        dDurationMs: 3319,
        wWinId: 1,
        segs: [
          { utf8: 'own' },
          { utf8: ' sausages', tOffsetMs: 280 },
          { utf8: ' no', tOffsetMs: 919 },
          { utf8: " it's", tOffsetMs: 1080 },
        ],
      },
      { tStartMs: 431469, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
      {
        tStartMs: 431479,
        dDurationMs: 4601,
        wWinId: 1,
        segs: [
          { utf8: 'disgusting' },
          { utf8: ' now', tOffsetMs: 1000 },
          { utf8: ' I', tOffsetMs: 1160 },
          { utf8: ' feel', tOffsetMs: 1321 },
          { utf8: ' better', tOffsetMs: 1681 },
        ],
      },
    ],
  }, { asr: true });

  const its = words.find((w) => w.text === "it's");
  const disgusting = words.find((w) => w.text === 'disgusting');
  const now = words.find((w) => w.text === 'now');
  assert.equal(disgusting.startMs, its.startMs + 250, 'shifted word moves right after the previous word');
  assert.equal(its.endMs, disgusting.startMs, 'no artificial silence before the final word');
  assert.ok(now.startMs - disgusting.endMs > 3000, 'real pause now falls after the final word');

  // Non-1000 ms offsets, punctuated sentence ends, speaker turns, sound tags and
  // non-ASR tracks keep their original timestamps.
  const nonAnchor = parser.parseWords({
    events: [
      { tStartMs: 1000, dDurationMs: 2000, wWinId: 1, segs: [{ utf8: 'for' }, { utf8: ' his', tOffsetMs: 200 }, { utf8: ' throat', tOffsetMs: 400 }] },
      { tStartMs: 3400, dDurationMs: 3000, wWinId: 1, segs: [{ utf8: 'and' }, { utf8: ' the', tOffsetMs: 1201 }] },
    ],
  }, { asr: true });
  assert.equal(nonAnchor.find((w) => w.text === 'and').startMs, 3400);

  const punctuated = parser.parseWords({
    events: [
      { tStartMs: 1000, dDurationMs: 2000, wWinId: 1, segs: [{ utf8: 'All' }, { utf8: ' done.', tOffsetMs: 300 }] },
      { tStartMs: 4000, dDurationMs: 2000, wWinId: 1, segs: [{ utf8: 'Next' }, { utf8: ' up', tOffsetMs: 1000 }] },
    ],
  }, { asr: true });
  assert.equal(punctuated.find((w) => w.text === 'Next').startMs, 4000);

  const speaker = parser.parseWords({
    events: [
      { tStartMs: 1000, dDurationMs: 2000, wWinId: 1, segs: [{ utf8: 'no' }, { utf8: " it's", tOffsetMs: 200 }] },
      { tStartMs: 4000, dDurationMs: 2000, wWinId: 1, segs: [{ utf8: 'wait', isSpeakerChange: 1 }, { utf8: ' now', tOffsetMs: 1000 }] },
    ],
  }, { asr: true });
  assert.equal(speaker.find((w) => w.text === 'wait').startMs, 4000);

  const manual = parser.parseWords({
    events: [
      { tStartMs: 1000, dDurationMs: 2000, wWinId: 1, segs: [{ utf8: 'no' }, { utf8: " it's", tOffsetMs: 200 }] },
      { tStartMs: 4000, dDurationMs: 2000, wWinId: 1, segs: [{ utf8: 'disgusting' }, { utf8: ' now', tOffsetMs: 1000 }] },
    ],
  }, { asr: false });
  assert.equal(manual.find((w) => w.text === 'disgusting').startMs, 4000);

  // Interpolated multi-word first segs with a synthetic 1000 ms gap must not split across silence.
  const interpolated = parser.parseWords({
    events: [
      { tStartMs: 0, dDurationMs: 1000, wWinId: 1, segs: [{ utf8: 'he' }, { utf8: ' left', tOffsetMs: 200 }] },
      { tStartMs: 5000, dDurationMs: 3000, wWinId: 1, segs: [{ utf8: 'good luck' }, { utf8: ' today', tOffsetMs: 2000 }] },
    ],
  }, { asr: true });
  assert.equal(interpolated.find((w) => w.text === 'good').startMs, 5000);

  // A multi-segment previous word checks its last segment onset so repair never cuts through it.
  const multiSegPrev = parser.parseWords({
    events: [
      { tStartMs: 200, dDurationMs: 1000, wWinId: 1, segs: [{ utf8: 'can' }, { utf8: "'t", tOffsetMs: 450 }] },
      { tStartMs: 1000, dDurationMs: 2000, wWinId: 1, segs: [{ utf8: 'go' }, { utf8: ' now', tOffsetMs: 1000 }] },
    ],
  }, { asr: true });
  assert.equal(multiSegPrev.find((w) => w.text === 'go').startMs, 1000);
  assert.ok(multiSegPrev.find((w) => w.text === "can't").endMs >= 1000);

  const multiSegFar = parser.parseWords({
    events: [
      { tStartMs: 200, dDurationMs: 1000, wWinId: 1, segs: [{ utf8: 'can' }, { utf8: "'t", tOffsetMs: 450 }] },
      { tStartMs: 4000, dDurationMs: 2000, wWinId: 1, segs: [{ utf8: 'go' }, { utf8: ' now', tOffsetMs: 1000 }] },
    ],
  }, { asr: true });
  assert.equal(multiSegFar.find((w) => w.text === 'go').startMs, 650 + 300);

  // Terminal abbreviations followed by a new sentence are not shifted backward or merged as a growing turn.
  const afterUs = parser.parseWords({
    events: [
      { tStartMs: 1000, dDurationMs: 2000, wWinId: 1, segs: [{ utf8: 'the' }, { utf8: ' U.S.', tOffsetMs: 600 }] },
      { tStartMs: 4500, dDurationMs: 3000, wWinId: 1, segs: [{ utf8: 'Next' }, { utf8: ' up', tOffsetMs: 1000 }] },
    ],
  }, { asr: true });
  assert.equal(afterUs.find((w) => w.text === 'Next').startMs, 4500);

  const overlappingPm = parser.parseWords({
    events: [
      { tStartMs: 0, dDurationMs: 2000, wWinId: 1, segs: [{ utf8: '>> At 5 p.m.' }] },
      { tStartMs: 1000, dDurationMs: 2000, wWinId: 1, segs: [{ utf8: '>> At 5 p.m. Then what?' }] },
    ],
  });
  assert.deepEqual(
    overlappingPm.map((w) => `${w.speakerStart ? '>> ' : ''}${w.text}`),
    ['>> At', '5', 'p.m.', '>> At', '5', 'p.m.', 'Then', 'what?']
  );

  // Intervening sound-tag events ([Applause], [Music]) during a long walkout pause
  // must not block repairing the shifted final word ("Jimmy" -> "Fallon", gclE4ZFSmnM).
  const walkout = parser.parseWords({
    events: [
      {
        tStartMs: 6720,
        dDurationMs: 3000,
        wWinId: 1,
        segs: [
          { utf8: 'very' },
          { utf8: ' funny', tOffsetMs: 159 },
          { utf8: ' guy', tOffsetMs: 480 },
          { utf8: ' Jimmy', tOffsetMs: 679 },
        ],
      },
      { tStartMs: 11230, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
      { tStartMs: 11240, dDurationMs: 3140, wWinId: 1, segs: [{ utf8: '[Applause]' }] },
      { tStartMs: 16240, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
      { tStartMs: 16250, dDurationMs: 3829, wWinId: 1, segs: [{ utf8: '[Music]' }] },
      { tStartMs: 16910, dDurationMs: 3169, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
      { tStartMs: 16920, dDurationMs: 3159, wWinId: 1, segs: [{ utf8: '[Applause]' }] },
      { tStartMs: 21070, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
      {
        tStartMs: 21080,
        dDurationMs: 5000,
        wWinId: 1,
        segs: [
          { utf8: 'Fallon' },
          { utf8: ' how', tOffsetMs: 1000 },
          { utf8: ' old', tOffsetMs: 1160 },
        ],
      },
    ],
  }, { asr: true });
  assert.deepEqual(
    walkout.map((w) => w.text),
    ['very', 'funny', 'guy', 'Jimmy', 'Fallon', '[Applause]', '[Music]', '[Applause]', 'how', 'old']
  );
  const jimmy = walkout.find((w) => w.text === 'Jimmy');
  const fallon = walkout.find((w) => w.text === 'Fallon');
  assert.equal(fallon.startMs, jimmy.startMs + 350);
  assert.equal(jimmy.endMs, fallon.startMs);
  assert.ok(fallon.endMs < 11240, 'repaired word ends before the applause starts');

  // Stuttered duplicate openings ("this"@0 "this"@1000) stay with the next sentence.
  const stutter = parser.parseWords({
    events: [
      { tStartMs: 1000, dDurationMs: 2000, wWinId: 1, segs: [{ utf8: "that's" }, { utf8: ' right', tOffsetMs: 300 }] },
      { tStartMs: 3300, dDurationMs: 2000, wWinId: 1, segs: [{ utf8: 'this' }, { utf8: ' this', tOffsetMs: 1000 }, { utf8: ' show', tOffsetMs: 1120 }] },
    ],
  }, { asr: true });
  assert.equal(stutter.find((w) => w.text === 'this').startMs, 3300);
});
