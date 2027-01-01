const test = require('node:test');
const assert = require('node:assert/strict');
require('../src/core/text-utils.js');
require('../src/core/chunker.js');
require('../src/core/disfluency.js');

const { Disfluency, CaptionChunker } = globalThis.YTSC;

/** Words 300ms apart, 250ms long, from a plain sentence. */
const timed = (sentence) =>
  sentence.split(' ').map((text, i) => ({ text, startMs: i * 300, endMs: i * 300 + 250 }));
const cleanText = (sentence, opts) =>
  new Disfluency(opts).clean(timed(sentence), opts).map((w) => w.text).join(' ');

test('drops fillers in English, German and Vietnamese', () => {
  assert.equal(cleanText('So, um, we started. Uh, it worked.'), 'So we started. It worked.');
  assert.equal(cleanText('Also, äh, ich glaube, ähm, dass'), 'Also, ich glaube, dass');
  assert.equal(cleanText('Thì, ờ, mình nghĩ là, ừm, tụi mình'), 'Thì, mình nghĩ là, tụi mình');
});

test('strips a leftover comma after a conjunction that only set off a filler', () => {
  assert.equal(cleanText('Und, äh, am Anfang'), 'Und am Anfang');
  assert.equal(cleanText('And, uh, then we left'), 'And then we left');
  assert.equal(cleanText('But, um, wait.'), 'But wait.');
  assert.equal(cleanText('và, ờ, rồi đi'), 'và rồi đi');
});

test('keeps a clause comma that is not just wrapping a filler', () => {
  assert.equal(cleanText('ich glaube, ähm, dass'), 'ich glaube, dass');
});

test('keeps words that only look like fillers', () => {
  // "à" is also a Vietnamese particle; "like"/"you know" are opt-in.
  assert.equal(cleanText('Anh đi à'), 'Anh đi à');
  assert.equal(cleanText('I like it, you know'), 'I like it, you know');
});

test('keeps a repeated phrase in a manual caption', () => {
  const words = timed('là nhà là nhà của nhau').map((word) => ({ ...word, estimated: true }));
  assert.equal(new Disfluency().clean(words).map((w) => w.text).join(' '), 'là nhà là nhà của nhau');
});

test('keeps adjacent pairs, even when the repeated word can start a false start', () => {
  for (const input of ['with with the photos', 'What does the “the” mean?', 'By “I” I mean myself.', 'và và rồi']) {
    const words = timed(input);
    assert.deepEqual(new Disfluency().clean(words), words);
  }
});

test('keeps the last timed copy of a repeated start when the speaker continues', () => {
  for (const input of ['I I think', 'I I I think']) {
    const words = timed(input);
    assert.deepEqual(new Disfluency().clean(words), words.slice(-2));
  }
  assert.equal(cleanText('I, I think so.'), 'I think so.');
  assert.equal(cleanText('I I I think the the main thing'), 'I think the the main thing');
  assert.equal(cleanText('I I I was I was ready'), 'I was ready');
});

test('repeated subject pronouns start a clause in Vietnamese, English and German', () => {
  for (const [language, input, expected] of [
    ['vi-VN', 'tôi tôi nghĩ', 'tôi nghĩ'],
    ['vi', 'tôi tôi nghĩ'.normalize('NFD'), 'tôi nghĩ'.normalize('NFD')],
    [undefined, 'tôi tôi hiểu', 'tôi hiểu'],
    ['vi', 'Tôi, ừm, tôi muốn hỏi.', 'Tôi muốn hỏi.'],
    ['vi', 'Hôm nay, mình mình sẽ đi.', 'Hôm nay, mình sẽ đi.'],
    ['vi', 'Nhưng chúng tôi chúng tôi vẫn đi.', 'Nhưng chúng tôi vẫn đi.'],
    ['en', 'We we agree.', 'We agree.'],
    ['en', 'You you can come.', 'You can come.'],
    ['de', 'Ich ich glaube schon.', 'Ich glaube schon.'],
    ['de', 'Er er kommt.', 'Er kommt.'],
  ]) {
    const words = new Disfluency().clean(timed(input), { language });
    assert.equal(textOf(words), expected, input);
  }
});

test('preserves ambiguous pronoun roles, quoted words and lexical repetitions', () => {
  for (const [language, input] of [
    ['vi', 'Họ hỏi tôi tôi nghĩ gì.'],
    ['vi', 'Họ hỏi chúng tôi chúng tôi cần gì.'],
    ['vi', '“Tôi” tôi viết hoa ở đây.'],
    ['vi', 'Từ từ rồi tôi sẽ kể, vân vân.'],
    ['en', 'I told you you were right.'],
    ['en', 'Ta ta for now.'],
    ['fr', 'Du du du da da da.'],
  ]) {
    const words = timed(input);
    assert.deepEqual(new Disfluency().clean(words, { language }), words, input);
  }
});

test('a live chunk can begin mid-clause or after a pause or speaker change', () => {
  const cleaner = new Disfluency();
  const words = timed('tôi tôi nghĩ gì');
  const options = { language: 'vi', previousWord: { text: 'hỏi', endMs: 0 } };
  assert.deepEqual(cleaner.clean(words, options), words);
  const afterPause = { ...options, previousWord: { text: 'hỏi', endMs: words[0].startMs - 600 } };
  assert.equal(textOf(cleaner.clean(words, afterPause)), 'tôi nghĩ gì');
  words[0].speakerStart = true;
  const newTurn = cleaner.clean(words, options);
  assert.equal(textOf(newTurn), 'tôi nghĩ gì');
  assert.equal(newTurn[0].speakerStart, true);
});

test('preserves repetitions that can carry emphasis or different grammatical roles', () => {
  for (const text of [
    'nobody, nobody believed it', 'không ai, không ai tin', 'No, no, no!',
    'WHOA WHOA WHOA?', 'very very good', 'tell you you did well', 'believe that that was me',
    'the problem is is it enough', 'she had had enough',
  ]) assert.equal(cleanText(text), text);
});

test('clean verbatim preserves both timed words in the Vietnamese expression “vân vân”', () => {
  // Vietnamese auto-captions from youtube.com/watch?v=nA_nwPQubhg at 1:22 and 2:07.
  for (const words of [
    [
      { text: 'vân', startMs: 81800, endMs: 81900 },
      { text: 'vân.', startMs: 81900, endMs: 82600 },
    ],
    [
      { text: 'vân', startMs: 127292, endMs: 127492 },
      { text: 'vân.', startMs: 127492, endMs: 127992 },
    ],
  ]) {
    assert.deepEqual(new Disfluency().clean(words), words);
  }
});

test('sees repeats through fillers', () => {
  assert.equal(cleanText("It's, um, it's surreal."), "It's surreal.");
  assert.equal(cleanText('but, uh, but here we are'), 'but here we are');
});

test('cut-off punctuation allows a restart and quotes still keep separate words', () => {
  for (const mark of ['—', '-', ';']) {
    const words = timed(`I${mark} I think`);
    assert.deepEqual(new Disfluency().clean(words), words.slice(1));
  }
  for (const input of ['By “I”, I mean myself.', 'They called it “you”— you heard them.']) {
    const words = timed(input);
    assert.deepEqual(new Disfluency().clean(words), words);
  }
});

test('a hesitation or lead-in can identify a false start at a chunk end or before a pause', () => {
  for (const [input, expected] of [
    ['so I I', 'so I'], ['I uh I', 'I'], ['with uh with', 'with'],
    ['very very', 'very very'], ['vân vân', 'vân vân'], ['I told you you', 'I told you you'],
  ]) {
    const words = timed(input);
    const cleaned = new Disfluency().clean(words);
    assert.equal(textOf(cleaned), expected, input);
    assert.equal(cleaned.at(-1).startMs, words.at(-1).startMs);
  }
  const words = timed('so I I');
  words.push({ text: 'think', startMs: 2000, endMs: 2300 });
  assert.equal(textOf(new Disfluency().clean(words)), 'so I think');
});

test('a final comma stays on the surviving copy of an unfinished restart', () => {
  for (const [input, expected] of [
    ["It's, um, it's, surreal.", "It's, surreal."],
    ['but, uh, but, then we', 'but, then we'],
    ['I was like, I was like, happy', 'I was like, happy'],
    ['I am, I am, and proud of it.', 'I am, I am, and proud of it.'],
  ]) {
    assert.equal(textOf(new Disfluency().clean(timed(input))), expected, input);
  }
});

test('repairs capitals and sentence punctuation', () => {
  assert.equal(cleanText('It happened. Um, it just did.'), 'It happened. It just did.');
  assert.equal(cleanText('That was it um.'), 'That was it.');
  assert.equal(cleanText('Um, hello'), 'Hello');
});

test('a dropped sound tag between a dropped sentence start and the next word keeps the capital for that word', () => {
  assert.equal(cleanText('Um [Music] so we start.'), 'So we start.');
  assert.equal(cleanText('Done. Uh, [Music] and then'), 'Done. And then');
});

test('absorbs dropped time into the previous word', () => {
  const words = [
    { text: 'So,', startMs: 0, endMs: 200 },
    { text: 'um,', startMs: 200, endMs: 900 },
    { text: 'we', startMs: 900, endMs: 1100 },
  ];
  const out = new Disfluency().clean(words);
  assert.deepEqual(out, [
    { text: 'So', startMs: 0, endMs: 900 },
    { text: 'we', startMs: 900, endMs: 1100 },
  ]);
  assert.equal(words[0].endMs, 200, 'input is not mutated');
  // Without absorbing, the 700ms "gap" would be a pause and split the chunk.
  assert.deepEqual(new CaptionChunker().build(out).map((c) => c.text), ['So we']);
});

test('aggressive mode also drops discourse markers', () => {
  assert.equal(
    cleanText('And, like, when we started, I mean, it was, you know, hard', { aggressive: true }),
    'And when we started, it was, hard'
  );
});

test('drop option removes only the chosen kinds', () => {
  assert.equal(cleanText('So, um, I I I think', { drop: ['repeat'] }), 'So, um, I think');
  assert.equal(cleanText('So, um, I I I think', { drop: ['filler'] }), 'So I I I think');
});

test('handles empty and filler-only input', () => {
  const d = new Disfluency();
  assert.deepEqual(d.clean([]), []);
  assert.deepEqual(d.clean(timed('um uh')), []);
});

test('shares unchanged words and copies only words repaired during cleaning', () => {
  const plain = timed('A completely ordinary caption.');
  const plainOut = new Disfluency().clean(plain);
  assert.deepEqual(plainOut, plain);
  plainOut.forEach((word, index) => assert.equal(word, plain[index]));

  const words = timed('So, um, we left.');
  const snapshot = words.map((word) => ({ ...word }));
  const out = new Disfluency().clean(words);
  assert.deepEqual(out.map((word) => word.text), ['So', 'we', 'left.']);
  assert.notEqual(out[0], words[0], 'text/timing repair does not mutate the source word');
  assert.equal(out[1], words[2]);
  assert.equal(out[2], words[3]);
  assert.deepEqual(words, snapshot);
});

test('clean verbatim drops every sound tag, [Music] included', () => {
  assert.equal(cleanText('[Applause] Thank you so much'), 'Thank you so much');
  assert.equal(cleanText('that was great [Laughter] anyway'), 'that was great anyway');
  assert.equal(cleanText('[Music] So, um, today we'), 'So today we', 'no ♪');
  assert.equal(cleanText('[Musik] [Applaus] Also, äh, ich'), 'Also, ich');
  assert.equal(cleanText('[âm nhạc] Xin chào'), 'Xin chào', 'multi-word tag');
  assert.equal(cleanText('[indistinct chatter in the background] hi'), 'hi', 'long tag');
  assert.equal(cleanText('[Music]'), '', 'music-only caption disappears');
});

test('clean verbatim drops one-token and glued Vietnamese sound tags', () => {
  const words = [
    { text: 'Tan', startMs: 0, endMs: 400 },
    { text: '[âm nhạc]', startMs: 400, endMs: 640 },
    { text: '[ca hát]', startMs: 640, endMs: 900 },
    { text: 'nay', startMs: 900, endMs: 1200 },
  ];
  assert.deepEqual(new Disfluency().clean(words).map((w) => w.text), ['Tan', 'nay']);
});

test('clean verbatim keeps a tag’s stop, and bleeped words', () => {
  assert.equal(cleanText('and that was it [Laughter]. So'), 'and that was it. So');
  assert.equal(cleanText('It ended. [Applause]. Next'), 'It ended. Next');
  assert.equal(cleanText('what the [ __ ] is that'), 'what the [ __ ] is that', '"[ __ ]" is a word, not a sound');
  assert.equal(cleanText('[an unclosed bracket and many more words follow'), '[an unclosed bracket and many more words follow');
});

test('clean verbatim leaves the gap a sound tag covered, and finds repeats across it', () => {
  const words = [
    { text: 'Hello', startMs: 0, endMs: 300 },
    { text: '[Applause]', startMs: 300, endMs: 4000 },
    { text: 'everyone', startMs: 4000, endMs: 4400 },
  ];
  const out = new Disfluency().clean(words);
  assert.deepEqual(out.map((w) => [w.text, w.startMs, w.endMs]), [['Hello', 0, 300], ['everyone', 4000, 4400]]);
  assert.equal(cleanText('I I [Laughter] I think'), 'I think');
});

test('clean verbatim stops a tag at its first "]", even before a full-width stop', () => {
  assert.equal(cleanText('[拍手]。 ありがとう [音楽]'), 'ありがとう');
  assert.equal(cleanText('はい [拍手]。 ありがとう'), 'はい。 ありがとう');
  assert.equal(cleanText('[Applause]and more] words'), '[Applause]and more] words', 'a "]" glued to letters is no tag end');
});

test('clean verbatim turns a comma before a tag into the tag’s stop', () => {
  assert.equal(cleanText('Well, [Laughter]. Next'), 'Well. Next');
  assert.equal(cleanText('Well, [Laughter] next'), 'Well, next', 'no stop on the tag: the comma stays');
});

test('a dropped tag that opened a caption cue hands the cue start to the next word', () => {
  const words = [
    { text: 'First', startMs: 0, endMs: 400, estimated: true, preserveLine: true, cueStart: true },
    { text: 'line', startMs: 400, endMs: 800, estimated: true, preserveLine: true },
    { text: '[Applause]', startMs: 8000, endMs: 8500, estimated: true, preserveLine: true, cueStart: true },
    { text: 'Thank', startMs: 8500, endMs: 9000, estimated: true, preserveLine: true },
    { text: 'you', startMs: 9000, endMs: 10000, estimated: true, preserveLine: true },
  ];
  const out = new Disfluency().clean(words);
  assert.deepEqual(out.map((w) => [w.text, Boolean(w.cueStart)]), [['First', true], ['line', false], ['Thank', true], ['you', false]]);
  assert.deepEqual(new CaptionChunker().build(out).map((c) => c.text), ['First line', 'Thank you']);
  assert.equal(words[3].cueStart, undefined, 'the input words are not changed');
});

test('a filler right after a dropped tag does not stretch the word before it over the pause', () => {
  const words = [
    { text: 'well', startMs: 0, endMs: 300 },
    { text: '[Applause]', startMs: 300, endMs: 5300 },
    { text: 'um', startMs: 5300, endMs: 5600 },
    { text: 'anyway', startMs: 5600, endMs: 6000 },
  ];
  const out = new Disfluency().clean(words);
  assert.deepEqual(out.map((w) => [w.text, w.startMs, w.endMs]), [['well', 0, 300], ['anyway', 5600, 6000]]);
  assert.deepEqual(new CaptionChunker().build(out).map((c) => c.text), ['well', 'anyway']);
});

test('repetition never crosses sentence, speaker, manual-cue or pause boundaries', () => {
  for (const punctuation of ['.', '?', '!', '。', '؟']) {
    const input = `I${punctuation} I think`;
    assert.equal(cleanText(input), input);
  }
  for (const boundary of [{ speakerStart: true }, { cueStart: true }, { estimated: true }]) {
    const words = timed('I I think');
    Object.assign(words[1], boundary);
    assert.deepEqual(new Disfluency().clean(words), words);
  }
  const words = timed('I I think');
  for (const word of words.slice(1)) {
    word.startMs += 2000;
    word.endMs += 2000;
  }
  assert.deepEqual(new Disfluency().clean(words), words);
  assert.equal(cleanText('I um. I think'), 'I. I think');
});

test('empty speaker turns disappear and never donate punctuation to another speaker', () => {
  assert.equal(cleanText('>> Um,'), '');
  assert.equal(cleanText('>> Um >> Hello'), 'Hello');
  assert.equal(cleanText('Hello >> [Laughter]. >> Bye'), 'Hello Bye');
  assert.equal(cleanText('>> [Applause] um'), '');
  const words = new Disfluency().clean(timed('Hello >> Um, she knows'));
  assert.equal(words[1].text, 'She');
  assert.equal(words[1].speakerStart, true);
  assert.equal(words[0].endMs, 250);
});

test('quote repair preserves opening and closing marks around removed fillers', () => {
  assert.equal(cleanText('I said, “Um hello.”'), 'I said, “Hello.”');
  assert.equal(cleanText('I said, "Uh hi."'), 'I said, "Hi."');
  assert.equal(cleanText('It was "fine um."'), 'It was "fine."');
  assert.equal(cleanText('>> "Uh >> hello'), 'hello', 'an unfinished quote stays with its speaker');
});

test('dropping a sound tag preserves the speaker boundary for the next word', () => {
  const input = timed('Hello >> [Music] bye');
  const output = new Disfluency().clean(input);
  assert.equal(output[1].speakerStart, true);
  assert.equal(textOf(output), 'Hello bye');
  assert.equal(input[1].text, '>>');
});

const textOf = words => words.map(w => w.text).join(' ');

test('detect does not search bracketed sound descriptions for hesitation fillers', () => {
  assert.deepEqual(new Disfluency().detect(timed('[um] hello')), [undefined, undefined]);
  assert.deepEqual(new Disfluency().detect(timed('[people say uh] hello')), [undefined, undefined, undefined, undefined]);
});

test('self-contained quotes and parentheses disappear with a removed filler', () => {
  for (const [input, expected] of [
    ['He said "um" to him', 'He said to him'],
    ['I said, "Um." Next sentence', 'I said. Next sentence'],
    ['He said (uh) to him', 'He said to him'],
    ['He said “um” to him', 'He said to him'],
    ['He said ("um") to him', 'He said to him'],
    ['He said （uh） to him', 'He said to him'],
    ['He said "um". Next', 'He said. Next'],
    ['I said "hello uh"', 'I said "hello"'],
  ]) assert.equal(cleanText(input), expected, input);
});

test('terminal repair avoids duplicate stops and closers in multiple scripts', () => {
  for (const [input, expected] of [
    ['He said "Done." um.', 'He said "Done."'],
    ['終わり。 ờ.', '終わり。'],
    ['終わり！ ờ.', '終わり！'],
    ['انتهى؟ um.', 'انتهى؟'],
    ['I said, "Hi," um."', 'I said, "Hi."'],
    ['I said، um.', 'I said.'],
    ['I said， um.', 'I said.'],
    ['I said、 um.', 'I said.'],
  ]) assert.equal(cleanText(input), expected, input);
  assert.equal(cleanText('انتهى؟ [Laughter].'), 'انتهى؟');
  assert.equal(cleanText('I said، [Laughter].'), 'I said.');
});

test('a chain of fillers preserves its entire pause once cumulative absorption reaches one second', () => {
  const words = [
    { text: 'Well', startMs: 0, endMs: 300 },
    { text: 'um', startMs: 300, endMs: 800 },
    { text: 'uh', startMs: 800, endMs: 1400 },
    { text: 'er', startMs: 1400, endMs: 2000 },
    { text: 'okay', startMs: 2000, endMs: 2300 },
  ];
  const original = structuredClone(words);
  const out = new Disfluency().clean(words);
  assert.deepEqual(out, [words[0], words[4]]);
  assert.deepEqual(new CaptionChunker().build(out).map(c => c.text), ['Well', 'okay']);
  assert.deepEqual(words, original);
  const short = [words[0], words[1], { text: 'uh', startMs: 800, endMs: 1000 }, { text: 'okay', startMs: 1000, endMs: 1300 }];
  assert.equal(new Disfluency().clean(short)[0].endMs, 1000, 'a genuinely short hesitation can still be absorbed');
});

test('complete emphatic replies stay while unfinished repeated prefixes still clean', () => {
  for (const input of [
    'Yes, I am, I am.', 'He is, he is!', 'She was, she was.',
    'We are, we are', 'You have, you have.', 'Yes, I am, I am. Next question.',
    'I am, I am, I am.', 'I am, I am, and proud of it.', 'I I I.', 'I I I',
    "It's, it's.", "I'm, I'm.",
  ]) assert.equal(cleanText(input), input);
  assert.equal(cleanText('I was like I was like happy'), 'I was like happy');
  assert.equal(cleanText('I was I was I was happy'), 'I was happy');
  assert.equal(cleanText('So I was like so I was like okay'), 'So I was like okay');
  assert.equal(cleanText("yeah okay I'll I'll go with that"), "yeah okay I'll go with that");
  assert.equal(cleanText("that too I'm I'm enjoying this"), "that too I'm enjoying this");
  assert.equal(cleanText("so you're you're adjusting fine"), "so you're adjusting fine");
  assert.equal(cleanText('we could we could have an evening'), 'we could have an evening');
  assert.equal(cleanText("I didn't I didn't get a card"), "I didn't get a card");
  assert.equal(cleanText("you haven't you haven't tried"), "you haven't tried");
  assert.equal(cleanText('I think I think well you never'), 'I think well you never');
});

test('bleeped words stay inline while sound tags are dropped', () => {
  const bleep = new Disfluency().clean(timed('what the [ __ ] is that'));
  assert.deepEqual(new CaptionChunker().build(bleep).map((c) => c.text), ['what the [ __ ] is that']);
  const words = new Disfluency().clean(timed('everybody [Applause] hello'));
  assert.deepEqual(new CaptionChunker().build(words).map((c) => c.text), ['everybody hello']);
});

test('clean verbatim drops isolated Heat and Foreign guesses on auto-captions', () => {
  const auto = { auto: true };
  assert.equal(cleanText('Heat. Heat.', auto), '');
  assert.equal(cleanText('Foreign! Foreign!', auto), '');
  assert.equal(cleanText('Hello. Heat. Heat. Welcome back.', auto), 'Hello. Welcome back.');
  assert.equal(cleanText('[Music] Heat.', auto), '');
  assert.equal(cleanText('hello [Music] Heat. [Music] welcome back.', auto), 'hello welcome back.');
  assert.equal(cleanText('hello [Music] Heat [Music] welcome back.', auto), 'hello welcome back.');
  assert.equal(cleanText('hello [Music] um Heat. [Applause] welcome', auto), 'hello welcome');
  assert.equal(cleanText('Hello. Heat um [Music] welcome', auto), 'Hello. welcome');
});

test('real heat and foreign phrases stay, and manual tracks keep isolated Heat', () => {
  assert.equal(cleanText('Turn up the heat.', { auto: true }), 'Turn up the heat.');
  assert.equal(cleanText('I feel the heat', { auto: true }), 'I feel the heat');
  assert.equal(cleanText('turn up the heat [Music] welcome', { auto: true }), 'turn up the heat welcome');
  assert.equal(cleanText('[Music] heat up the room', { auto: true }), 'heat up the room');
  assert.equal(cleanText('foreign policy talks', { auto: true }), 'foreign policy talks');
  assert.equal(cleanText('Heat. Heat.'), 'Heat. Heat.');
  const manual = timed('Heat. Heat.').map((word) => ({ ...word, estimated: true }));
  assert.equal(new Disfluency().clean(manual).map((w) => w.text).join(' '), 'Heat. Heat.');
});

test('dropping a sound tag on a manual cue line preserves the break and reply timestamp', () => {
  require('../src/core/rolling-merger.js');
  const { Json3Parser } = require('../src/core/json3-parser.js');
  const words = new Json3Parser().parseWords({
    events: [
      { tStartMs: 0, dDurationMs: 4500, segs: [{ utf8: '- Hello\n[Music] - Hi' }] },
      { tStartMs: 5000, dDurationMs: 1000, segs: [{ utf8: 'Next' }] },
    ],
  });
  const snapshot = structuredClone(words);
  const cleaned = new Disfluency().clean(words);
  const chunks = new CaptionChunker().build(cleaned);
  assert.deepEqual(chunks.map((c) => c.text), ['- Hello', '- Hi', 'Next']);
  assert.equal(chunks[0].startMs, 0);
  assert.ok(chunks[1].startMs >= 3000, `second line starts at its own timestamp (${chunks[1].startMs}ms)`);
  assert.equal(chunks[2].startMs, 5000);
  assert.deepEqual(words, snapshot, 'source words are not mutated');

  // A standalone tag line between two manual lines splits them at their own timestamps too.
  const threeLines = new Json3Parser().parseWords({
    events: [
      { tStartMs: 0, dDurationMs: 4500, segs: [{ utf8: '- Hello\n[Music]\n- Hi' }] },
    ],
  });
  const threeChunks = new CaptionChunker().build(new Disfluency().clean(threeLines));
  assert.deepEqual(threeChunks.map((c) => c.text), ['- Hello', '- Hi']);
  assert.ok(threeChunks[1].startMs >= 3000);
});

test('live cleaning keeps heat when the previous chunk ended mid-phrase', () => {
  const words = [{ text: 'heat.', startMs: 900, endMs: 1150 }];
  const previousWord = { text: 'the', startMs: 600, endMs: 850 };
  assert.deepEqual(new Disfluency().clean(words, { auto: true, previousWord }), words);
  assert.deepEqual(
    new Disfluency().clean(words, { auto: true, previousWord: { text: 'Hello.', startMs: 0, endMs: 400 } }),
    []
  );
});

test('standalone letter labels like "World War I." are not deleted before lowercase ASR pronouns', () => {
  const words = [
    { text: 'World', startMs: 0, endMs: 250 },
    { text: 'War', startMs: 250, endMs: 500 },
    { text: 'I.', startMs: 500, endMs: 750 },
    { text: 'i', startMs: 800, endMs: 950 },
    { text: 'was', startMs: 950, endMs: 1150 },
    { text: 'there.', startMs: 1150, endMs: 1450 },
  ];
  assert.equal(
    new Disfluency().clean(words, { language: 'en' }).map((w) => w.text).join(' '),
    'World War I. i was there.'
  );
});
