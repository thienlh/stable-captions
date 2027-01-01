const test = require('node:test');
const assert = require('node:assert/strict');
require('../src/core/text-utils.js');
require('../src/core/rolling-merger.js');
require('../src/core/json3-parser.js');
require('../src/core/cue-lookup.js');
require('../src/core/chunker.js');
require('../src/core/disfluency.js');

const { Json3Parser, CaptionChunker, LiveChunker, Disfluency, cueAtTime, TextUtils } = globalThis.YTSC;

const w = (text, startMs, endMs = startMs + 300) => ({ text, startMs, endMs });

test('chunks stay short: max words and max chars', () => {
  const words = 'one two three four five six seven eight'.split(' ').map((t, i) => w(t, i * 300));
  const chunks = new CaptionChunker({ maxWords: 6, strandWords: 0 }).build(words);
  assert.deepEqual(chunks.map((c) => c.text), ['one two three four five six', 'seven eight']);
  for (const c of new CaptionChunker({ maxChars: 12, strandWords: 0 }).build(words)) {
    assert.ok(c.text.length <= 12, c.text);
  }
});

test('Boring fills one line; the other styles keep short bursts', () => {
  const words = 'one two three four five six seven eight nine ten eleven twelve'.split(' ').map((t, i) => w(t, i * 300));
  assert.deepEqual(new CaptionChunker({ style: 'boring' }).build(words).map((c) => c.text), [
    'one two three four five six seven',
    'eight nine ten eleven twelve',
  ]);
  for (const style of [undefined, 'frosted', 'tiktok']) {
    assert.equal(new CaptionChunker({ style }).build(words)[0].text, 'one two three four five six', style);
  }
});

test('setStyle changes the chunk length of the next build', () => {
  const words = 'one two three four five six seven eight'.split(' ').map((t, i) => w(t, i * 300));
  const chunker = new CaptionChunker({ strandWords: 0 });
  chunker.setStyle('boring');
  assert.deepEqual(chunker.build(words).map((c) => c.text), ['one two three four five six seven', 'eight']);
  chunker.setStyle('frosted');
  assert.deepEqual(chunker.build(words).map((c) => c.text), ['one two three four five six', 'seven eight']);
});

test('Boring breaks at a comma only once the chunk is longer', () => {
  const words = [w('So', 0), w('one,', 300), w('two', 600), w('three,', 900), w('four', 1200)];
  assert.deepEqual(new CaptionChunker().build(words).map((c) => c.text), ['So one, two three,', 'four']);
  assert.deepEqual(new CaptionChunker({ style: 'boring' }).build(words).map((c) => c.text), ['So one, two three, four']);
});

const sentence = (text) => text.split(' ').map((t, i) => w(t, i * 300));

test('a sentence end a few words past a full chunk joins it when it fits', () => {
  const chunks = new CaptionChunker().build(sentence('And I would want to do that. Then more'));
  assert.deepEqual(chunks.map((c) => c.text), ['And I would want to do that.', 'Then more']);
});

test('a stranded sentence end that does not fit moves the cut back to the last comma', () => {
  const chunks = new CaptionChunker().build(sentence('but then, actually, the paper would come along, and then'));
  assert.deepEqual(chunks.map((c) => c.text), ['but then, actually,', 'the paper would come along,', 'and then']);
});

test('without a comma, a stranded sentence end splits the sentence about evenly', () => {
  const chunks = new CaptionChunker().build(sentence('How hard could it be to walk up the stairs?'));
  assert.deepEqual(chunks.map((c) => c.text), ['How hard could it be to', 'walk up the stairs?']);
});

test('a longer run to the sentence end is cut at the size cap as usual', () => {
  const chunks = new CaptionChunker().build(sentence('I would kick it up into high gear like this.'));
  assert.deepEqual(chunks.map((c) => c.text), ['I would kick it up into', 'high gear like this.']);
});

test('chunks break at sentence ends, commas and pauses', () => {
  const chunks = new CaptionChunker().build([
    w('Hallo.', 0),
    w('Wir', 300),
    w('lernen', 600),
    w('heute,', 900),
    w('glaube', 1200),
    w('ich', 1500),
    w('später', 3000), // 1.2s pause
  ]);
  assert.deepEqual(chunks.map((c) => c.text), ['Hallo.', 'Wir lernen heute,', 'glaube ich', 'später']);
});

test('chunk end is held briefly but never overlaps the next chunk', () => {
  const chunks = new CaptionChunker({ maxWords: 1, holdMs: 500, strandWords: 0 }).build([w('a', 0, 200), w('b', 400), w('c', 5000, 5200)]);
  assert.equal(chunks[0].endMs, 400);
  assert.equal(chunks[1].endMs, 1200);
  assert.equal(cueAtTime(chunks, 1500), null);
  assert.equal(cueAtTime(chunks, 5100).text, 'c');
});

test('parseWords uses ASR per-word offsets and caps lingering words', () => {
  const words = new Json3Parser().parseWords({
    events: [
      { tStartMs: 0, dDurationMs: 99999, wWinId: 0 },
      {
        tStartMs: 1000,
        dDurationMs: 6000,
        wWinId: 1,
        segs: [{ utf8: 'Liebe' }, { utf8: ' Freunde', tOffsetMs: 400 }, { utf8: ' der', tOffsetMs: 900 }],
      },
      { tStartMs: 2500, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
      { tStartMs: 2510, dDurationMs: 5000, wWinId: 1, segs: [{ utf8: 'Sonne' }] },
    ],
  });
  assert.deepEqual(words, [
    { text: 'Liebe', startMs: 1000, endMs: 1400 },
    { text: 'Freunde', startMs: 1400, endMs: 1900 },
    { text: 'der', startMs: 1900, endMs: 2510 },
    { text: 'Sonne', startMs: 2510, endMs: 4510 },
  ]);
});

test('manual lyric lines stay whole, wrap, and do not swallow a repeated line', () => {
  const words = new Json3Parser().parseWords({
    events: [
      { tStartMs: 14883, dDurationMs: 4070, segs: [{ utf8: 'Sau bao năm lang thang anh vẫn quay về nhà' }] },
      { tStartMs: 18953, dDurationMs: 3964, segs: [{ utf8: 'Mang theo bao lo âu anh vẫn quay về nhà' }] },
      { tStartMs: 45325, dDurationMs: 3956, segs: [{ utf8: 'Tell yourself don’t live like this' }] },
      { tStartMs: 49281, dDurationMs: 3959, segs: [{ utf8: 'Tell yourself don’t live like this' }] },
      { tStartMs: 76441, dDurationMs: 3600, segs: [{ utf8: 'bao nhiêu đêm anh mong nhớ,\nbao nhiêu đêm anh chờ' }] },
      { tStartMs: 88393, dDurationMs: 3405, segs: [{ utf8: 'Để về đâu về đâu' }] },
      { tStartMs: 91798, dDurationMs: 2620, segs: [{ utf8: 'Về đâu khi cơn giông kéo đến' }] },
    ],
  });
  const chunks = new CaptionChunker().build(words);
  assert.deepEqual(
    chunks.map((c) => c.text),
    [
      'Sau bao năm lang thang anh vẫn quay về nhà',
      'Mang theo bao lo âu anh vẫn quay về nhà',
      'Tell yourself don’t live like this',
      'Tell yourself don’t live like this',
      'bao nhiêu đêm anh mong nhớ, bao nhiêu đêm anh chờ',
      'Để về đâu về đâu',
      'Về đâu khi cơn giông kéo đến',
    ]
  );
  // Long lines wrap near the middle. The authored newline is kept as the break.
  assert.equal(chunks[0].words.find((w) => w.lineBreak)?.text, 'anh');
  const wrapped = new CaptionChunker().build(
    new Json3Parser().parseWords({
      events: [
        {
          tStartMs: 0,
          dDurationMs: 4000,
          segs: [{ utf8: 'Và bao nhiêu đêm anh cô đơn lang thang tìm về một nơi xa vắng' }],
        },
      ],
    })
  );
  assert.equal(wrapped[0].words.find((w) => w.lineBreak)?.text, 'lang');
  assert.equal(chunks[2].words.some((w) => w.lineBreak), true);
  assert.equal(chunks[4].words.find((w) => w.lineBreak)?.text, 'bao');
  assert.equal(chunks[0].endMs, 18953);
  assert.ok(chunks[0].words.every((w) => w.estimated));
});

test('manual line balancing skips lopsided splits that would strand a trailing emoji after unspaced CJK text', () => {
  const unspacedWithEmoji = new Json3Parser().parseWords({
    events: [
      { tStartMs: 0, dDurationMs: 4000, segs: [{ utf8: 'いつかやろうと思って後回しにしているものたちの、ちょっとした休憩場所になっています 🥲' }] },
      { tStartMs: 4000, dDurationMs: 3000, segs: [{ utf8: 'いつかやろうと思って後回しにしている ものたちの休憩場所になっています' }] },
    ],
  });
  const chunks = new CaptionChunker().build(unspacedWithEmoji);
  const lines = (chunk) => TextUtils.captionText(chunk.words.map((w) => ({ ...w, text: (w.lineBreak ? '/' : '') + w.text })));
  assert.equal(lines(chunks[0]), 'いつかやろうと思って後回しにしているものたちの、/ちょっとした休憩場所になっています 🥲', 'does not strand trailing emoji on its own line');
  assert.equal(lines(chunks[1]), 'いつかやろうと思って後回しにしている /ものたちの休憩場所になっています', 'still splits near the midpoint when balanced');
});

test('a one-word lyric cue stays on its own line and is not cleaned away', () => {
  const words = new Json3Parser().parseWords({
    events: [
      { tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: 'come back' }] },
      { tStartMs: 1000, dDurationMs: 800, segs: [{ utf8: 'stay' }] },
      { tStartMs: 1800, dDurationMs: 800, segs: [{ utf8: 'Ah' }] },
      { tStartMs: 2600, dDurationMs: 800, segs: [{ utf8: 'Stay' }] },
      { tStartMs: 3400, dDurationMs: 800, segs: [{ utf8: 'Stay' }] },
    ],
  });
  assert.ok(words.filter((w) => w.text === 'stay' || w.text === 'Ah' || w.text === 'Stay').every((w) => w.estimated && w.cueStart));
  const chunks = new CaptionChunker().build(new Disfluency().clean(words));
  assert.deepEqual(chunks.map((c) => c.text), ['come back', 'stay', 'Ah', 'Stay', 'Stay']);
  assert.equal(chunks[0].endMs, 1000);
});

test('untimed one-word auto-captions are still grouped into chunks', () => {
  const words = new Json3Parser().parseWords({
    events: [
      { tStartMs: 0, dDurationMs: 400, segs: [{ utf8: 'Wir' }] },
      { tStartMs: 400, dDurationMs: 400, segs: [{ utf8: 'sprechen' }] },
      { tStartMs: 800, dDurationMs: 500, segs: [{ utf8: 'Deutsch.' }] },
    ],
  });
  assert.equal(words.some((w) => w.estimated || w.cueStart), false);
  assert.deepEqual(new CaptionChunker().build(words).map((c) => c.text), ['Wir sprechen Deutsch.']);
});

test('formatted captions with their own line breaks stay short single lines and keep highlight timing', () => {
  const words = new Json3Parser().parseWords({
    events: [
      { tStartMs: 3431, dDurationMs: 3849, segs: [{ utf8: 'Like, long introductions are\nno good.' }] },
      { tStartMs: 7280, dDurationMs: 1450, segs: [{ utf8: 'Sam knows.' }] },
      { tStartMs: 8730, dDurationMs: 1560, segs: [{ utf8: 'Alright, ready,\neverybody?' }] },
      { tStartMs: 11300, dDurationMs: 1990, segs: [{ utf8: "I'm not gonna ask if the mic\nis working like in" }] },
      { tStartMs: 13290, dDurationMs: 1420, segs: [{ utf8: 'every talk so far.' }] },
    ],
  });
  assert.equal(words.some((w) => w.estimated || w.cueStart || w.lineBreak), false);
  const chunks = new CaptionChunker().build(words);
  assert.deepEqual(chunks.map((c) => c.text), [
    'Like, long introductions',
    'are no good.',
    'Sam knows.',
    'Alright, ready, everybody?',
    "I'm not gonna ask if the",
    'mic is working like',
    'in every talk so far.',
  ]);
  for (const chunk of chunks) assert.equal(chunk.words.some((w) => w.lineBreak), false);
});

test('parseWords spreads manual sentence timing and drops rolling repeats', () => {
  const parser = new Json3Parser();
  const manual = parser.parseWords({ events: [{ tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: 'aa bb' }] }] });
  assert.deepEqual(manual, [
    { text: 'aa', startMs: 0, endMs: 500, estimated: true, preserveLine: true, cueStart: true },
    { text: 'bb', startMs: 500, endMs: 1000, estimated: true, preserveLine: true },
  ]);

  const rolling = parser.parseWords({
    events: [
      { tStartMs: 0, dDurationMs: 900, segs: [{ utf8: 'Was' }] },
      { tStartMs: 500, dDurationMs: 900, segs: [{ utf8: 'Was bedeutet' }] },
      { tStartMs: 1000, dDurationMs: 1000, segs: [{ utf8: 'Was bedeutet dieses Wort?' }] },
    ],
  });
  assert.deepEqual(rolling.map((x) => x.text), ['Was', 'bedeutet', 'dieses', 'Wort?']);
});

// Reconstructed from the reported screenshot, not a downloaded video fixture.
const lectureText = 'So the number of rules you find is about the same as the number of examples you have.';

test('the reported lecture sentence uses short timed chunks in every style', () => {
  const words = new Json3Parser().parseWords({ events: [
    { tStartMs: 189000, dDurationMs: 5000, segs: [{ utf8: lectureText }] },
  ] });
  assert.ok(words.every((word) => word.estimated && !word.preserveLine));
  const snapshot = structuredClone(words);
  for (const style of ['frosted', 'tiktok', 'boring']) {
    for (const clean of [false, true]) {
      const input = clean ? new Disfluency().clean(words) : words;
      const chunks = new CaptionChunker({ style }).build(input);
      assert.ok(chunks.length > 1, style);
      assert.equal(chunks.map((chunk) => chunk.text).join(' '), lectureText);
      assert.equal(chunks[0].startMs, 189000);
      for (const [i, chunk] of chunks.entries()) {
        assert.ok(chunk.words.length <= (style === 'boring' ? 7 : 6), chunk.text);
        assert.ok(chunk.text.length <= (style === 'boring' ? 42 : 30), chunk.text);
        assert.equal(chunk.words.some((word) => word.lineBreak), false);
        assert.equal(cueAtTime(chunks, chunk.startMs), chunk);
        assert.ok(chunk.endMs > chunk.startMs);
        if (chunks[i + 1]) assert.ok(chunk.endMs <= chunks[i + 1].startMs);
      }
    }
  }
  assert.deepEqual(words, snapshot, 'style changes and cleaning leave source timing intact');
});

test('long unpunctuated manual captions and occasional authored wraps still split', () => {
  const texts = [lectureText.slice(0, -1), lectureText.replace('find is', 'find\nis'), lectureText];
  const words = new Json3Parser().parseWords({ events: texts.map((text, i) => ({
    tStartMs: i * 5000, dDurationMs: 5000, segs: [{ utf8: text }],
  })) });
  const chunks = new CaptionChunker().build(new Disfluency().clean(words));
  assert.equal(chunks.map((chunk) => chunk.text).join(' '), texts.join(' ').replace(/\s+/g, ' '));
  assert.ok(chunks.every((chunk) => chunk.text.length <= 30));
  assert.ok(chunks.every((chunk) => chunk.words.every((word) => !word.lineBreak && !word.preserveLine)));
  for (const start of [0, 5000, 10000]) assert.equal(cueAtTime(chunks, start).startMs, start);
});

test('estimated word timing alone does not suppress size, sentence or pause breaks', () => {
  const words = [
    ...sentence(lectureText),
    w('Next.', 10000),
    w('Later', 12000), w('words', 12300),
  ].map((word) => ({ ...word, estimated: true }));
  const chunks = new CaptionChunker().build(words);
  assert.ok(chunks.every((chunk) => chunk.text.length <= 30));
  assert.deepEqual(chunks.slice(-2).map((chunk) => chunk.text), ['Next.', 'Later words']);
  assert.ok(chunks.some((chunk) => chunk.text.endsWith('have.')));
});

test('punctuated lyrics, repeats and filler-shaped lyrics stay whole in every style', () => {
  const texts = ['Ah, come back to me.', 'Ah, come back to me.', 'Stay', 'Stay'];
  const words = new Json3Parser().parseWords({ events: texts.map((text, i) => ({
    tStartMs: i * 3000, dDurationMs: 3000, segs: [{ utf8: text }],
  })) });
  assert.ok(words.every((word) => word.estimated && word.preserveLine));
  for (const style of ['frosted', 'tiktok', 'boring']) {
    const chunks = new CaptionChunker({ style }).build(new Disfluency().clean(words));
    assert.deepEqual(chunks.map((chunk) => chunk.text), texts);
    assert.deepEqual(chunks.map((chunk) => chunk.startMs), [0, 3000, 6000, 9000]);
    assert.equal(chunks[0].endMs, 3000);
  }
});

test('an oversized lyric cue splits safely without cleaning away sung repetitions', () => {
  const text = 'Ah come back come back to me and stay with me until the morning light shines through';
  const words = new Json3Parser().parseWords({ events: [
    { tStartMs: 0, dDurationMs: 8000, segs: [{ utf8: text }] },
    { tStartMs: 8000, dDurationMs: 3000, segs: [{ utf8: 'Ah come back' }] },
  ] });
  const chunks = new CaptionChunker().build(new Disfluency().clean(words));
  assert.equal(chunks.slice(0, -1).map((chunk) => chunk.text).join(' '), text);
  assert.ok(chunks.slice(0, -1).every((chunk) => chunk.text.length <= 30));
  assert.equal(chunks.at(-1).text, 'Ah come back');
  assert.equal(chunks.at(-1).startMs, 8000);
});

test('slow manual cues stay continuously visible when split, while real cue gaps remain', () => {
  const text = 'Ah come back come back to me and stay with me until the morning light shines through';
  const words = new Json3Parser().parseWords({ events: [
    { tStartMs: 0, dDurationMs: 30000, segs: [{ utf8: text }] },
    { tStartMs: 32000, dDurationMs: 3000, segs: [{ utf8: 'Ah come back' }] },
  ] });
  const slowWords = words.filter((word) => word.startMs < 30000);
  for (let i = 1; i < slowWords.length; i++) {
    assert.equal(slowWords[i - 1].endMs, slowWords[i].startMs, 'estimated intervals must stay continuous');
  }
  assert.equal(slowWords.at(-1).endMs, 30000);
  for (const style of ['frosted', 'tiktok', 'boring']) {
    for (const clean of [false, true]) {
      const chunks = new CaptionChunker({ style }).build(clean ? new Disfluency().clean(words) : words);
      const slowChunks = chunks.slice(0, -1);
      assert.ok(slowChunks.length > 1);
      assert.equal(slowChunks.map((chunk) => chunk.text).join(' '), text);
      for (let i = 1; i < slowChunks.length; i++) {
        assert.equal(slowChunks[i - 1].endMs, slowChunks[i].startMs, `${style}: no blank interval between chunks`);
        assert.ok(cueAtTime(chunks, slowChunks[i].startMs - 1));
      }
      for (const time of [21471, 22058, 26765, 26911, 29999]) assert.ok(cueAtTime(chunks, time));
      assert.equal(cueAtTime(chunks, 31000), null, 'silence between authored cues is still blank');
      assert.equal(cueAtTime(chunks, 32000)?.text, 'Ah come back');
    }
  }
});

test('word-timed auto-captions retain exact starts and normal short chunking', () => {
  const texts = lectureText.split(' ');
  const words = new Json3Parser().parseWords({ events: [{
    tStartMs: 189000,
    dDurationMs: 6000,
    segs: texts.map((text, i) => ({ utf8: `${i ? ' ' : ''}${text}`, tOffsetMs: i * 300 })),
  }] });
  assert.equal(words.some((word) => word.estimated || word.preserveLine || word.lineBreak), false);
  assert.deepEqual(words.map((word) => word.startMs), texts.map((_, i) => 189000 + i * 300));
  const chunks = new CaptionChunker().build(new Disfluency().clean(words));
  assert.equal(chunks.map((chunk) => chunk.text).join(' '), lectureText);
  assert.ok(chunks.every((chunk) => chunk.text.length <= 30));
});

test('chunks break and early-cut at full-width CJK and Arabic clause marks', () => {
  const cjk = [w('今天', 0), w('我们', 300), w('学习，', 600), w('然后', 900), w('休息。', 1200)];
  assert.deepEqual(new CaptionChunker().build(cjk).map((c) => c.text), ['今天 我们 学习，', '然后 休息。']);

  const arabic = [w('مرحبا', 0), w('بكم', 300), w('اليوم،', 600), w('كيف', 900), w('حالك؟', 1200)];
  assert.deepEqual(new CaptionChunker().build(arabic).map((c) => c.text), ['مرحبا بكم اليوم،', 'كيف حالك؟']);
});

test('onset-pause detection breaks hidden ASR pauses even when endMs is stretched to the next word', () => {
  const words = [
    { text: 'outside', startMs: 0, endMs: 250 },
    { text: 'of', startMs: 250, endMs: 400 },
    { text: 'my', startMs: 400, endMs: 550 },
    { text: 'father', startMs: 550, endMs: 1750 }, // 1260ms onset gap (stretched endMs hides it)
    { text: 'that', startMs: 1810, endMs: 2050 },
    { text: 'sounded', startMs: 2050, endMs: 2350 },
    { text: 'weird', startMs: 2350, endMs: 2700 },
  ];
  assert.deepEqual(
    new CaptionChunker().build(words).map((c) => c.text),
    ['outside of my father', 'that sounded weird']
  );
});

test('unpunctuated tracks step back past dangling starters and split at internal soft pauses', () => {
  const words = [
    { text: 'do', startMs: 0, endMs: 200 },
    { text: 'you', startMs: 200, endMs: 400 },
    { text: 'do', startMs: 400, endMs: 600 },
    { text: 'it', startMs: 600, endMs: 800 },
    { text: "I'm", startMs: 800, endMs: 1000 },
    { text: 'the', startMs: 1000, endMs: 1200 },
    { text: 'farthest', startMs: 1200, endMs: 1500 },
    { text: 'thing', startMs: 1500, endMs: 1800 },
    { text: 'from', startMs: 1800, endMs: 2000 },
    { text: 'a', startMs: 2000, endMs: 2150 },
    { text: 'girly', startMs: 2150, endMs: 2450 },
    { text: 'girl', startMs: 2450, endMs: 2750 },
  ];
  const chunks = new CaptionChunker().build(words).map((c) => c.text);
  assert.deepEqual(chunks, ['do you do it', "I'm the farthest thing", 'from a girly girl']);

  // Internal soft pause (~600ms silence after "gorgeous") beats cutting after "it's".
  const softPause = [
    { text: 'really', startMs: 0, endMs: 300 },
    { text: "it's", startMs: 300, endMs: 550 },
    { text: 'gorgeous', startMs: 550, endMs: 1700 }, // 1150ms onset step (~650ms silence)
    { text: "it's", startMs: 1700, endMs: 1950 },
    { text: 'very', startMs: 1950, endMs: 2200 },
    { text: "Valentine's", startMs: 2200, endMs: 2550 },
    { text: 'Day', startMs: 2550, endMs: 2800 },
    { text: 'dress', startMs: 2800, endMs: 3100 },
  ];
  assert.deepEqual(
    new CaptionChunker().build(softPause).map((c) => c.text),
    ["really it's gorgeous", "it's very", "Valentine's Day dress"]
  );
});

test('unpunctuated tracks split full chunks before likely sentence-start capitals', () => {
  // Real pattern from YouTube Vietnamese ASR: no punctuation, "Thế" starts a new
  // sentence while "thế" appears lowercase elsewhere in the same track.
  const timed = (texts, step = 200) =>
    texts.map((text, i) => ({ text, startMs: i * step, endMs: (i + 1) * step }));
  const vi = timed([
    'trải', 'nghiệm', 'nha', 'Thế', 'còn', 'đây', 'chính', 'là',
    'phòng', 'khách', 'như', 'thế', 'này', 'như', 'thế', 'kia',
  ]);
  const chunks = new CaptionChunker().build(vi, { language: 'vi' }).map((c) => c.text);
  assert.equal(chunks[0], 'trải nghiệm nha');
  assert.ok(chunks[1].startsWith('Thế còn đây'), chunks.join(' | '));

  // Vietnamese question-final "không" stays at the end of its sentence instead of
  // being pulled across onto the capitalized start of the next sentence.
  const viQuestion = timed([
    'mọi', 'người', 'biết', 'tại', 'sao', 'không', 'Bởi', 'vì', 'bởi', 'vì', 'bởi', 'vậy',
  ]);
  assert.deepEqual(
    new CaptionChunker().build(viQuestion, { language: 'vi' }).map((c) => c.text),
    ['mọi người biết tại sao không', 'Bởi vì bởi vì bởi vậy']
  );

  // Proper nouns (never lowercase), adjacent Title-Case pairs ("New York"),
  // and mid-phrase dangling predecessors ("và Trải") are not treated as sentence breaks.
  const noSplit = timed([
    'bạn', 'cùng', 'gặp', 'Hà', 'và', 'Trải', 'nghiệm', 'ở',
    'nhà', 'trải', 'nghiệm', 'trải', 'nghiệm', 'cùng', 'gặp', 'bạn',
  ]);
  assert.equal(
    new CaptionChunker().build(noSplit, { language: 'vi' })[0].text,
    'bạn cùng gặp Hà và Trải'
  );
  const titlePair = timed([
    'we', 'visited', 'New', 'York', 'for', 'fun', 'then',
    'new', 'new', 'new', 'fun', 'later',
  ]);
  assert.equal(
    new CaptionChunker().build(titlePair, { language: 'en' })[0].text,
    'we visited New York for fun'
  );

  // English "I" / "I'm" / etc. are always capitalized, so they must not mask a
  // sentence-start capital immediately before them (e.g. "After I", "Because I'm").
  const beforeI = timed([
    'we', 'went', 'home', 'early', 'After', 'I', 'think',
    'after', 'after', 'after', 'home', 'again',
  ]);
  assert.equal(
    new CaptionChunker().build(beforeI, { language: 'en' })[0].text,
    'we went home early'
  );
  const beforeIm = timed([
    'we', 'went', 'home', 'early', 'Because', "I'm", 'tired',
    'because', 'because', 'because', 'home', 'again',
  ]);
  assert.equal(
    new CaptionChunker().build(beforeIm, { language: 'en' })[0].text,
    'we went home early'
  );

  // German capitalizes all nouns, so language: 'de' opts out of capital cuts.
  const de = timed([
    'wir', 'haben', 'großes', 'Haus', 'und', 'Garten', 'hier',
    'haus', 'haus', 'haus', 'garten', 'garten', 'garten',
  ]);
  assert.equal(
    new CaptionChunker().build(de, { language: 'de' })[0].text,
    'wir haben großes Haus'
  );
  assert.equal(
    new CaptionChunker().build(de, { language: 'en' })[0].text,
    'wir haben großes'
  );

  // An internal soft pause still beats a sentence-start capital inside the same chunk.
  const pauseBeatsCap = [
    { text: 'trải', startMs: 0, endMs: 200 },
    { text: 'nghiệm', startMs: 200, endMs: 400 },
    { text: 'Thế', startMs: 400, endMs: 600 },
    { text: 'còn', startMs: 600, endMs: 1200 }, // 600ms step (~350ms silence)
    { text: 'đây', startMs: 1200, endMs: 1400 },
    { text: 'chính', startMs: 1400, endMs: 1600 },
    { text: 'là', startMs: 1600, endMs: 1800 },
    { text: 'thế', startMs: 1800, endMs: 2000 },
    { text: 'thế', startMs: 2000, endMs: 2200 },
  ];
  assert.equal(
    new CaptionChunker().build(pauseBeatsCap, { language: 'vi' })[0].text,
    'trải nghiệm Thế còn'
  );
});

test('chunks carry deterministic speakerTurn only when speaker markers are present', () => {
  const solo = new CaptionChunker().build([
    { text: 'Hello.', startMs: 0, endMs: 400 },
    { text: 'World.', startMs: 500, endMs: 900 },
  ]);
  assert.ok(solo.every((c) => c.speakerTurn === undefined), 'solo tracks leave speakerTurn unset');

  const dialogue = new CaptionChunker().build([
    { text: 'Welcome.', startMs: 0, endMs: 400, speakerStart: true },
    { text: 'Today.', startMs: 500, endMs: 800 },
    { text: 'Thanks.', startMs: 1000, endMs: 1400, speakerStart: true },
    { text: 'Sure.', startMs: 1600, endMs: 1900, speakerStart: true },
  ]);
  assert.deepEqual(dialogue.map((c) => c.speakerTurn), [0, 0, 1, 2]);

  const live = new LiveChunker();
  assert.equal(live.push(['Hello.'], 0)[0].speakerTurn, undefined, 'solo live chunks stay unmarked');
  assert.equal(live.push(['>>', 'Hi.'], 100)[0].speakerTurn, 1, 'first switch after prior speech starts turn 1');
  assert.equal(live.push(['Still', 'here.'], 200)[0].speakerTurn, 1);
  assert.equal(live.push(['>>', 'Bye.'], 300)[0].speakerTurn, 2);
});

test('speakerMarkers: false omits >> from chunk text and width budgets while keeping speaker breaks and turns', () => {
  const dialogue = [
    { text: 'Welcome', startMs: 0, endMs: 300, speakerStart: true },
    { text: 'back', startMs: 300, endMs: 600 },
    { text: 'to', startMs: 600, endMs: 800 },
    { text: 'the', startMs: 800, endMs: 1000 },
    { text: 'show', startMs: 1000, endMs: 1300 },
    { text: 'pal', startMs: 1300, endMs: 1600 }, // 28 chars without ">> ", 31 chars with ">> "
    { text: 'Thanks!', startMs: 1700, endMs: 2100, speakerStart: true },
  ];
  const chunker = new CaptionChunker();
  const withMarkers = chunker.build(dialogue, { speakerMarkers: true });
  assert.deepEqual(withMarkers.map((c) => c.text), ['>> Welcome back', 'to the show pal', '>> Thanks!']);

  const withoutMarkers = chunker.build(dialogue, { speakerMarkers: false });
  assert.deepEqual(withoutMarkers.map((c) => c.text), ['Welcome back to the show pal', 'Thanks!']);
  assert.deepEqual(withoutMarkers.map((c) => c.speakerTurn), [0, 1], 'speakerTurn still increments');
  assert.equal(withoutMarkers[0].words[0].speakerStart, true);
  assert.equal(withoutMarkers[1].words[0].speakerStart, true);
});

test('LiveChunker respects speakerMarkers in width budgets and updates rules without dropping pending words', () => {
  // "Welcome back everyone today." is 28 chars without ">> ", 31 chars with ">> ".
  const withMarkers = new LiveChunker({ speakerMarkers: true });
  assert.deepEqual(
    withMarkers.push(['>>', 'Welcome', 'back', 'everyone', 'today.'], 0).map((c) => c.text),
    ['>> Welcome back everyone', 'today.']
  );

  const withoutMarkers = new LiveChunker({ speakerMarkers: false });
  const single = withoutMarkers.push(['>>', 'Welcome', 'back', 'everyone', 'today.'], 0);
  assert.deepEqual(single.map((c) => c.text), ['Welcome back everyone today.']);
  assert.equal(single[0].words[0].speakerStart, true);
  assert.equal(single[0].speakerTurn, 0);

  // Toggling speakerMarkers mid-utterance keeps pending words intact and preserves style.
  const toggled = new LiveChunker({ style: 'frosted', speakerMarkers: true });
  assert.deepEqual(toggled.push(['>>', 'Welcome', 'back', 'everyone'], 0), []);
  toggled.setSpeakerMarkers(false);
  assert.deepEqual(
    toggled.push(['today.'], 100).map((c) => c.text),
    ['Welcome back everyone today.']
  );

  // setStyle preserves speakerMarkers, and setSpeakerMarkers preserves style.
  toggled.setStyle('boring');
  assert.equal(toggled.rules.opts.speakerMarkers, false);
  assert.equal(toggled.rules.opts.maxChars, 42);
  toggled.setSpeakerMarkers(true);
  assert.equal(toggled.rules.opts.speakerMarkers, true);
  assert.equal(toggled.rules.opts.maxChars, 42);
});

test('auto-translated tracks do not break into 1-word chunks on synthetic word spans, while keeping real pauses', () => {
  // Real opening of 1PcNhNgPwhE (Vietnamese ASR -> English tlang=en).
  const payload = {
    events: [
      { tStartMs: 190, dDurationMs: 4380, wWinId: 1, segs: [{ utf8: 'Hello' }, { utf8: ' everyone,', tOffsetMs: 1110 }, { utf8: ' welcome', tOffsetMs: 2220 }] },
      { tStartMs: 2490, dDurationMs: 2080, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
      { tStartMs: 2500, dDurationMs: 3569, wWinId: 1, segs: [{ utf8: 'back' }, { utf8: ' to', tOffsetMs: 457 }, { utf8: ' the', tOffsetMs: 914 }, { utf8: ' show!', tOffsetMs: 1371 }, { utf8: ' Looking', tOffsetMs: 1828 }] },
      { tStartMs: 4560, dDurationMs: 1509, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
      { tStartMs: 4570, dDurationMs: 3300, wWinId: 1, segs: [{ utf8: 'at' }, { utf8: " today's", tOffsetMs: 264 }, { utf8: ' scene,', tOffsetMs: 528 }] },
      { tStartMs: 14559, dDurationMs: 5101, wWinId: 1, segs: [{ utf8: 'Standing' }, { utf8: ' in', tOffsetMs: 1380 }, { utf8: ' a', tOffsetMs: 2760 }] },
      { tStartMs: 17550, dDurationMs: 2000, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
      { tStartMs: 17560, dDurationMs: 3570, wWinId: 1, segs: [{ utf8: 'location' }, { utf8: ' with', tOffsetMs: 885 }, { utf8: ' the', tOffsetMs: 1770 }] },
      { tStartMs: 19650, dDurationMs: 2000, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
      { tStartMs: 19660, dDurationMs: 3780, wWinId: 1, segs: [{ utf8: 'best' }, { utf8: ' view.', tOffsetMs: 270 }] },
    ],
  };
  const words = new Json3Parser().parseWords(payload, { asr: true, translated: true });
  const chunker = new CaptionChunker();
  const frosted = chunker.build(words, { language: 'en', translated: true }).map((c) => c.text);
  assert.deepEqual(frosted, [
    'Hello everyone,',
    'welcome back to the show!',
    "Looking at today's scene,",
    'Standing in a location',
    'with the best view.',
  ]);
  const boring = new CaptionChunker({ style: 'boring' }).build(words, { language: 'en', translated: true }).map((c) => c.text);
  assert.deepEqual(boring, [
    'Hello everyone, welcome back to the show!',
    "Looking at today's scene,",
    'Standing in a location with the best view.',
  ]);

  // A subsequent non-translated ASR build on the same chunker still detects onset pauses.
  const nativeAsr = [
    { text: 'outside', startMs: 0, endMs: 250 },
    { text: 'of', startMs: 250, endMs: 400 },
    { text: 'my', startMs: 400, endMs: 550 },
    { text: 'father', startMs: 550, endMs: 1750 },
    { text: 'that', startMs: 1810, endMs: 2050 },
    { text: 'sounded', startMs: 2050, endMs: 2350 },
    { text: 'weird', startMs: 2350, endMs: 2700 },
  ];
  assert.deepEqual(
    chunker.build(nativeAsr, { language: 'en', translated: false }).map((c) => c.text),
    ['outside of my father', 'that sounded weird']
  );
});

test('a full Japanese chunk is cut before a phrase, not inside one, and stays about one line long', () => {
  const words = new Json3Parser().parseWords({
    events: [
      { tStartMs: 0, dDurationMs: 6000, segs: [{ utf8: 'と言っても、ちゃんとした編集だったとは、\nちょっと言えない部分があるんです。' }] },
    ],
  });
  const chunks = new CaptionChunker().build(words);
  assert.equal(chunks.map((c) => c.text).join('').replace(/ /g, ''), 'と言っても、ちゃんとした編集だったとは、ちょっと言えない部分があるんです。');
  for (const chunk of chunks) assert.ok(TextUtils.columns(chunk.text) <= 30, chunk.text);
  assert.ok(chunks.some((c) => c.text.startsWith('編集')), chunks.map((c) => c.text).join(' | '));
});

test('unpunctuated ASR keeps shifted sentence-final words, negated closers, and soft-pause tails intact', () => {
  // 1. Shifted pre-pause word ("disgusting") stays with "no it's" instead of spilling into the next chunk.
  const shiftedWords = new Json3Parser().parseWords({
    events: [
      {
        tStartMs: 424199,
        dDurationMs: 4840,
        wWinId: 1,
        segs: [
          { utf8: 'have' },
          { utf8: ' you', tOffsetMs: 81 },
          { utf8: ' made', tOffsetMs: 241 },
          { utf8: ' your', tOffsetMs: 400 },
        ],
      },
      { tStartMs: 425710, dDurationMs: 3329, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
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
  assert.deepEqual(
    new CaptionChunker().build(shiftedWords, { language: 'en' }).map((c) => c.text),
    ['have you made', 'your own sausages', "no it's disgusting", 'now I feel better']
  );

  // 2. Negated clause-closers ("isn't") are not pulled across a real pause into the next sentence.
  const negPause = [
    { text: 'it', startMs: 0, endMs: 200 },
    { text: 'sounds', startMs: 200, endMs: 500 },
    { text: 'erotic', startMs: 500, endMs: 1180 },
    { text: 'it', startMs: 1180, endMs: 1340 },
    { text: 'really', startMs: 1340, endMs: 1620 },
    { text: "isn't", startMs: 1620, endMs: 2820 }, // 1.6s onset pause after "isn't"
    { text: "it's", startMs: 3260, endMs: 3460 },
    { text: 'the', startMs: 3460, endMs: 3580 },
    { text: 'least', startMs: 3580, endMs: 3860 },
    { text: 'erotic', startMs: 3860, endMs: 4200 },
    { text: 'thing', startMs: 4200, endMs: 4500 },
  ];
  assert.deepEqual(
    new CaptionChunker().build(negPause, { language: 'en' }).map((c) => c.text),
    ['it sounds erotic', "it really isn't", "it's the least erotic thing"]
  );

  // 3. A single sentence-final word before a 400-700 ms conversational pause stays with its sentence.
  const softTailFit = [
    { text: 'was', startMs: 0, endMs: 150 },
    { text: 'to', startMs: 150, endMs: 260 },
    { text: 'kind', startMs: 260, endMs: 440 },
    { text: 'of', startMs: 440, endMs: 560 },
    { text: 'laugh', startMs: 560, endMs: 820 },
    { text: 'it', startMs: 820, endMs: 960 },
    { text: 'off', startMs: 960, endMs: 1720 }, // ~510 ms onset pause after "off"
    { text: 'like', startMs: 1720, endMs: 1880 },
    { text: 'it', startMs: 1880, endMs: 1960 },
    { text: 'was', startMs: 1960, endMs: 2120 },
    { text: 'no', startMs: 2120, endMs: 2280 },
    { text: 'big', startMs: 2280, endMs: 2480 },
    { text: 'deal', startMs: 2480, endMs: 2780 },
  ];
  assert.deepEqual(
    new CaptionChunker().build(softTailFit, { language: 'en' }).map((c) => c.text),
    ['was to kind of laugh it off', 'like it was no big deal']
  );

  const softTailBalance = [
    { text: 'so', startMs: 0, endMs: 120 },
    { text: 'I', startMs: 120, endMs: 200 },
    { text: "don't", startMs: 200, endMs: 520 },
    { text: 'piss', startMs: 520, endMs: 840 },
    { text: 'anybody', startMs: 840, endMs: 1200 },
    { text: 'else', startMs: 1200, endMs: 1520 },
    { text: 'off', startMs: 1520, endMs: 2360 }, // ~590 ms onset pause after "off"
    { text: 'and', startMs: 2360, endMs: 2440 },
    { text: 'I', startMs: 2440, endMs: 2560 },
    { text: 'see', startMs: 2560, endMs: 2840 },
    { text: 'this', startMs: 2840, endMs: 3080 },
    { text: 'guy', startMs: 3080, endMs: 3320 },
  ];
  assert.deepEqual(
    new CaptionChunker().build(softTailBalance, { language: 'en' }).map((c) => c.text),
    ["so I don't piss", 'anybody else off', 'and I see this guy']
  );

  // 4. Tie-breaking in earlyCut prefers the fuller non-dangling first chunk.
  const tiedBalance = [
    { text: 'times', startMs: 0, endMs: 240 },
    { text: 'more', startMs: 240, endMs: 480 },
    { text: 'disgusting', startMs: 480, endMs: 960 },
    { text: 'than', startMs: 960, endMs: 1080 },
    { text: 'a', startMs: 1080, endMs: 1640 },
    { text: 'rat', startMs: 1640, endMs: 2640 }, // 750 ms onset pause after "rat"
    { text: 'you', startMs: 2640, endMs: 2760 },
    { text: 'know', startMs: 2760, endMs: 3040 },
  ];
  assert.deepEqual(
    new CaptionChunker().build(tiedBalance, { language: 'en' }).map((c) => c.text),
    ['times more disgusting', 'than a rat', 'you know']
  );

  // 5. A weaker soft pause after the next word does not override a stronger clean boundary before it.
  const strongerBoundary = [
    { text: 'the', startMs: 0, endMs: 150 },
    { text: 'show', startMs: 150, endMs: 350 },
    { text: 'was', startMs: 350, endMs: 550 },
    { text: 'really', startMs: 550, endMs: 900 },
    { text: 'wonderful', startMs: 900, endMs: 2100 }, // 1200 ms step -> 650 ms onset pause
    { text: 'now', startMs: 2100, endMs: 2850 }, // 750 ms step -> 500 ms onset pause
    { text: 'we', startMs: 2850, endMs: 3000 },
    { text: 'can', startMs: 3000, endMs: 3150 },
    { text: 'go', startMs: 3150, endMs: 3300 },
    { text: 'home', startMs: 3300, endMs: 3600 },
  ];
  assert.deepEqual(
    new CaptionChunker().build(strongerBoundary, { language: 'en' }).map((c) => c.text),
    ['the show was really wonderful', 'now we can go home']
  );
});

test('titles, abbreviations, and name initials stay in the same chunk as their following word', () => {
  const build = (text, opts) => new CaptionChunker(opts).build(sentence(text)).map((c) => c.text);

  // Mid-chunk and sentence-opening honorifics never trigger a sentence break.
  assert.deepEqual(build('I watched Dr. Oz yesterday.'), ['I watched Dr. Oz yesterday.']);
  assert.deepEqual(build('Dr. Oz said it works.'), ['Dr. Oz said it works.']);
  assert.deepEqual(build('Mr. Beast and Mrs. Smith visited St. Louis.'), [
    'Mr. Beast and',
    'Mrs. Smith visited St. Louis.',
  ]);
  assert.deepEqual(build('We saw Prof. Cox talk about Mt. Everest.'), [
    'We saw Prof. Cox talk',
    'about Mt. Everest.',
  ]);
  assert.deepEqual(build('Dr. Who is No. 1 on my list.'), ['Dr. Who is No. 1 on my list.']);
  assert.deepEqual(build('No. I do not think so.'), ['No.', 'I do not think so.']);

  // Bound prefix landing at maxWords or maxChars moves into the next chunk with its name.
  assert.deepEqual(
    build('Yesterday I went to see Dr. Oz on television last night.'),
    ['Yesterday I went to see', 'Dr. Oz on television', 'last night.']
  );
  assert.deepEqual(
    build('Earlier this morning I met Dr. Oz on the show.'),
    ['Earlier this morning I met', 'Dr. Oz on the show.']
  );

  // earlyCut avoids splitting between a title and its name even when that cut looks more even.
  assert.deepEqual(
    build('Remembering Dr. Oz really helped.'),
    ['Remembering Dr. Oz', 'really helped.']
  );
  assert.deepEqual(
    build('Dr. Oz vs. Mr. Beast in St. Louis!'),
    ['Dr. Oz vs. Mr. Beast', 'in St. Louis!']
  );

  // Middle initials, multi-initials, and scientific names stay together; real single-letter stops still break.
  assert.deepEqual(build('John F. Kennedy spoke today.'), ['John F. Kennedy spoke today.']);
  assert.deepEqual(build('J. K. Rowling wrote that book.'), ['J. K. Rowling wrote that book.']);
  assert.deepEqual(build('A T. rex was huge.'), ['A T. rex was huge.']);
  assert.deepEqual(build('I got an A. Then I celebrated.'), ['I got an A.', 'Then I celebrated.']);
  assert.deepEqual(build('It is Plan B. Now we wait.'), ['It is Plan B.', 'Now we wait.']);

  // Chained titles/initials move together across a chunk boundary.
  assert.deepEqual(
    build('Yesterday evening I read J. K. Rowling on the train.'),
    ['Yesterday evening I read', 'J. K. Rowling on the train.']
  );

  // General abbreviations stay mid-sentence but still break before a new sentence.
  assert.deepEqual(build('The U.S. government announced it.'), ['The U.S. government', 'announced it.']);
  assert.deepEqual(build('We left at 5 p.m. Then we ate.'), ['We left at 5 p.m.', 'Then we ate.']);
  assert.deepEqual(build('We left at 5 p.m. yesterday.'), ['We left at 5 p.m. yesterday.']);
  assert.deepEqual(build('AT 5 P.M. WE LEFT.'), ['AT 5 P.M.', 'WE LEFT.']);
  assert.deepEqual(build('It took 5 ms. Then it ran.'), ['It took 5 ms.', 'Then it ran.']);
  assert.deepEqual(build('Meet me on Main St. Then go.'), ['Meet me on Main St.', 'Then go.']);
  assert.deepEqual(build('Ms. Smith met us in St. Louis.'), ['Ms. Smith met us in St. Louis.']);

  // Stretched ASR onset pause on "Dr." does not split "Dr. Oz".
  const stretchedDr = [
    { text: 'I', startMs: 0, endMs: 150 },
    { text: 'met', startMs: 150, endMs: 350 },
    { text: 'Dr.', startMs: 350, endMs: 1350 }, // 1000ms onset step (800ms estimated pause)
    { text: 'Oz', startMs: 1350, endMs: 1600 },
    { text: 'today.', startMs: 1600, endMs: 1950 },
  ];
  assert.deepEqual(
    new CaptionChunker().build(stretchedDr).map((c) => c.text),
    ['I met', 'Dr. Oz today.']
  );
  const soloStretchedDr = [
    { text: 'Dr.', startMs: 0, endMs: 1000 },
    { text: 'Oz', startMs: 1000, endMs: 1300 },
    { text: 'agreed.', startMs: 1300, endMs: 1700 },
  ];
  assert.deepEqual(
    new CaptionChunker().build(soloStretchedDr).map((c) => c.text),
    ['Dr. Oz agreed.']
  );
});
