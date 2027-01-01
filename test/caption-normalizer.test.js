const test = require('node:test');
const assert = require('node:assert/strict');
require('../src/core/text-utils.js');
require('../src/core/rolling-merger.js');
require('../src/core/json3-parser.js');
require('../src/core/disfluency.js');
require('../src/core/caption-normalizer.js');

const { CaptionNormalizer, Json3Parser, Disfluency } = globalThis.YTSC;
const { clips } = require('./fixtures/clean-verbatim-video.json');

const normalizer = new CaptionNormalizer();

/** Timed words 300ms apart, 250ms long, from a plain sentence. */
const timed = (sentence) =>
  sentence.split(' ').map((text, i) => ({ text, startMs: i * 300, endMs: i * 300 + 250 }));

const normText = (sentence, opts = { language: 'en' }) =>
  normalizer.normalize(timed(sentence), opts).map((w) => w.text).join(' ');

test('de-shouts broadcast ALL-CAPS bursts including mid-sentence transitions', () => {
  assert.equal(
    normText("SO, WHAT'S BEEN GOING ON? DID YOU MOVE HERE? I HEARD YOU moved here to LA."),
    "So, what's been going on? Did you move here? I heard you moved here to LA."
  );
  assert.equal(
    normText("I SAID HORROR FEATURE. I WANTED TO say horror picture and horror film."),
    'I said horror feature. I wanted to say horror picture and horror film.'
  );
  assert.equal(
    normText("NO, IT'S ALL RIGHT. I'VE BEEN MOCKED by red-headed Scottish women before now."),
    "No, it's all right. I've been mocked by red-headed Scottish women before now."
  );
  assert.equal(
    normText("Well, you should be cuz YOU CAN'T SWIM. I DON'T KNOW ABOUT THIS."),
    "Well, you should be cuz you can't swim. I don't know about this."
  );
  assert.equal(
    normText("Yeah, and now I'm 50 and I'm STUCK HERE."),
    "Yeah, and now I'm 50 and I'm stuck here."
  );
  assert.equal(
    normText("I CAME HERE WHEN I WAS 32. AND NOW I'M HERE."),
    "I came here when I was 32. And now I'm here."
  );
});

test('restores proper nouns, mixed-case brands, and acronyms from the same video lexicon', () => {
  assert.equal(
    normText('BASICALLY, I WAS IN ALABAMA. Why were you in Alabama?'),
    'Basically, I was in Alabama. Why were you in Alabama?'
  );
  assert.equal(
    normText('I BOUGHT THE DVD. I WATCHED YOUTUBE ON MY IPHONE. I love YouTube on my iPhone and my DVD.'),
    'I bought the DVD. I watched YouTube on my iPhone. I love YouTube on my iPhone and my DVD.'
  );
  assert.equal(
    normText('I HEARD YOU moved here to LA. I MOVED TO LA TOO.'),
    'I heard you moved here to LA. I moved to LA too.'
  );
});

test('excludes interjections from proper-noun learning when de-shouting', () => {
  const words = [
    ...timed('OH, WOW. I WELL, BASICALLY, I WAS IN ALABAMA.'),
    ...timed('Is that expen- Oh, you wait. I always suggest that Well, I think so. Why were you in Alabama?'),
  ];
  const out = normalizer.normalize(words, { language: 'en' }).map((w) => w.text).join(' ');
  assert.match(out, /^Oh, wow\. I well, basically, I was in Alabama\./);
});

test('preserves isolated acronyms and short acronym pairs while avoiding cross-language collisions', () => {
  assert.equal(
    normText('I bought the DVD. I moved to LA. The US FDA and BBC TV announced it.'),
    'I bought the DVD. I moved to LA. The US FDA and BBC TV announced it.'
  );
  // "AI" in Vietnamese means "who"; "LA" in French means "the".
  assert.equal(
    normText('AI BIẾT CHUYỆN NÀY KHÔNG?', { language: 'vi' }),
    'Ai biết chuyện này không?'
  );
  assert.equal(
    normText('LA MAISON EST TRÈS GRANDE.', { language: 'fr' }),
    'La maison est très grande.'
  );
});

test('repairs lowercase sentence starts and English first-person pronouns without touching abbreviations or brands', () => {
  assert.equal(
    normText("OH, OKAY, GOOD. then so it's why were you in Alabama?"),
    "Oh, okay, good. Then so it's why were you in Alabama?"
  );
  assert.equal(
    normText('What about swimming? no, swimming.'),
    'What about swimming? No, swimming.'
  );
  assert.equal(
    normText("and i think i'm ready because i've tried."),
    "And I think I'm ready because I've tried."
  );
  // Non-English "i" (e.g. Polish/Croatian conjunction "and") stays lowercase mid-sentence.
  assert.equal(
    normText('Kawa i herbata.', { language: 'pl' }),
    'Kawa i herbata.'
  );
  // Abbreviations and camelCase brand names stay intact.
  assert.equal(
    normText('We used e.g. python and iPhone works with U.S. adapters.'),
    'We used e.g. python and iPhone works with U.S. adapters.'
  );
  assert.equal(
    normText('I watched Dr. Oz yesterday. I WATCHED DR. OZ YESTERDAY.'),
    'I watched Dr. Oz yesterday. I watched Dr. Oz yesterday.'
  );
  assert.equal(
    normText('I LIVE IN THE U.S. THEN I MOVED. The U.S. government agreed.'),
    'I live in the U.S. Then I moved. The U.S. government agreed.'
  );
  assert.equal(
    normText('AT 5 P.M. WE LEFT. AT 5 P.M. EST WE ARRIVED.'),
    'At 5 p.m. We left. At 5 p.m. est we arrived.'
  );
});

test('handles speaker starts conservatively: capitalizes de-shouted turns and real pauses, skips mid-clause misfires', () => {
  // Diarizer misfire mid-clause: "And your nails" + >> "are really blue." (0ms gap, no stop)
  const misfire = [
    { text: 'And', startMs: 0, endMs: 200 },
    { text: 'your', startMs: 200, endMs: 400 },
    { text: 'nails', startMs: 400, endMs: 600 },
    { text: 'are', startMs: 600, endMs: 800, speakerStart: true },
    { text: 'really', startMs: 800, endMs: 1000 },
    { text: 'blue.', startMs: 1000, endMs: 1200 },
  ];
  assert.equal(
    normalizer.normalize(misfire, { language: 'en' }).map((w) => w.text).join(' '),
    'And your nails are really blue.'
  );

  // De-shouted speaker turn ("Oh, I GET" / ">> HAPPENED TO ME.") gets capitalized after >>.
  const shoutTurn = [
    { text: 'Oh,', startMs: 0, endMs: 100, speakerStart: true },
    { text: 'I', startMs: 100, endMs: 200 },
    { text: 'GET', startMs: 200, endMs: 300 },
    { text: 'HAPPENED', startMs: 300, endMs: 500, speakerStart: true },
    { text: 'TO', startMs: 500, endMs: 600 },
    { text: 'ME.', startMs: 600, endMs: 800 },
  ];
  assert.equal(
    normalizer.normalize(shoutTurn, { language: 'en' }).map((w) => w.text).join(' '),
    'Oh, I get Happened to me.'
  );

  // Lowercase word after a real pause with speakerStart gets capitalized.
  const pausedTurn = [
    { text: 'Wait', startMs: 0, endMs: 200 },
    { text: 'no,', startMs: 1000, endMs: 1200, speakerStart: true },
    { text: 'really.', startMs: 1200, endMs: 1500 },
  ];
  assert.equal(
    normalizer.normalize(pausedTurn, { language: 'en' }).map((w) => w.text).join(' '),
    'Wait No, really.'
  );
});

test('cleans colliding and malformed punctuation while keeping ellipses, interrobangs, and sound tags', () => {
  assert.equal(
    normText('Hello,, world.. Really,. Wait?. Sure!. ,and then... What?! [APPLAUSE] [ __ ]'),
    'Hello, world. Really. Wait? Sure! And then... What?! [APPLAUSE] [ __ ]'
  );
  // Stray leading comma mid-sentence is stripped without forcing capitalization.
  assert.equal(
    normText('Wait ,and then go.'),
    'Wait and then go.'
  );
  // Standalone music note is never touched.
  const withNote = [
    { text: '♪', startMs: 0, endMs: 500, standalone: true },
    { text: 'hello..', startMs: 600, endMs: 900 },
  ];
  const out = normalizer.normalize(withNote, { language: 'en' });
  assert.equal(out[0], withNote[0]);
  assert.equal(out[1].text, 'Hello.');
});

test('auto-translated tracks lowercase mid-sentence boundary function words while preserving titles, quotes, and German nouns', () => {
  // Auto-translated English: cue-boundary capitals on function words are lowered.
  assert.equal(
    normText('So today we are going to And then The main reason Because it works.', { language: 'en', translated: true }),
    'So today we are going to and then the main reason because it works.'
  );
  // Titles ("The Matrix"), proper nouns ("Apple"), and quotes survive.
  assert.equal(
    normText('We watched The Matrix and she works at Apple and said, "That\'s true."', { language: 'en', translated: true }),
    'We watched The Matrix and she works at Apple and said, "That\'s true."'
  );
  // Auto-translated Vietnamese function words.
  assert.equal(
    normText('Tôi nghĩ rằng Và sau đó Trong nhà có người.', { language: 'vi', translated: true }),
    'Tôi nghĩ rằng và sau đó trong nhà có người.'
  );
  // German nouns must NEVER be lowercased mid-sentence even on translated tracks.
  assert.equal(
    normText('Wir gehen in die Schule und das Haus ist groß.', { language: 'de', translated: true }),
    'Wir gehen in die Schule und das Haus ist groß.'
  );
  // Non-translated ASR keeps unpunctuated restarts ("DO all the You have to be careful").
  assert.equal(
    normText('YOU GET TO DO all the You have to be careful.', { language: 'en', translated: false }),
    'You get to do all the You have to be careful.'
  );
});

test('handles non-cased scripts cleanly and respects live previousWord continuity', () => {
  assert.equal(
    normText('今日はいい天気ですね.. 本当に,,', { language: 'ja', translated: true }),
    '今日はいい天気ですね. 本当に,'
  );
  // Mid-sentence live chunk continues lowercase when previousWord had no stop.
  const liveChunk = timed('to Scotland for Christmas.');
  const continued = normalizer.normalize(liveChunk, {
    language: 'en',
    previousWord: { text: 'back', startMs: -250, endMs: -50 },
  });
  assert.equal(continued.map((w) => w.text).join(' '), 'to Scotland for Christmas.');
  // After a sentence stop, live chunk capitalizes its first word.
  const fresh = normalizer.normalize(liveChunk, {
    language: 'en',
    previousWord: { text: 'happens.', startMs: -250, endMs: -50 },
  });
  assert.equal(fresh.map((w) => w.text).join(' '), 'To Scotland for Christmas.');
});

test('does not mutate input words and reuses unchanged word objects', () => {
  const words = timed('Hello world. Everything is fine.');
  const snapshot = structuredClone(words);
  const out = normalizer.normalize(words, { language: 'en' });
  assert.deepEqual(words, snapshot);
  for (let i = 0; i < words.length; i++) {
    assert.equal(out[i], words[i], `unchanged word ${i} should be reused by reference`);
  }
});

test('real clip: calms mid-sentence ALL-CAPS burst in the clean-verbatim video fixture', () => {
  const parser = new Json3Parser();
  const cleaner = new Disfluency();
  const words = cleaner.clean(parser.parseWords(clips.whoa, { asr: true }), { language: 'en' });
  const normalized = normalizer.normalize(words, { language: 'en' });
  assert.equal(
    normalized.map((w) => w.text).join(' '),
    'Much? Are they going to be like whoa whoa whoa?'
  );
});

test('capitalizes after paused sound tags without inventing capitals from silences or mid-sentence tags', () => {
  const unpunctuated = [
    { text: 'please', startMs: 0, endMs: 300 },
    { text: 'welcome', startMs: 300, endMs: 600 },
    { text: 'everybody', startMs: 600, endMs: 1000 },
    { text: '[Applause]', startMs: 1200, endMs: 3000, standalone: true },
    { text: '♪', startMs: 3000, endMs: 5000, standalone: true },
    { text: 'hello', startMs: 8000, endMs: 8300 },
    { text: 'there', startMs: 8300, endMs: 8600 },
    { text: 'everyone', startMs: 8600, endMs: 9000 },
    { text: 'because', startMs: 10500, endMs: 10800 }, // 1.5s silence must not invent a capital
    { text: 'my', startMs: 10800, endMs: 11000 },
    { text: 'next', startMs: 11000, endMs: 11300 },
    { text: 'question', startMs: 11300, endMs: 11600 },
  ];
  assert.equal(
    normalizer.normalize(unpunctuated, { language: 'en' }).map((w) => w.text).join(' '),
    'Please welcome everybody [Applause] ♪ Hello there everyone because my next question'
  );

  // YouTube ASR often shifts the final word of an unpunctuated sentence onto the next
  // event (leaving a 1-2s gap before it and 1s after it); never uppercase those words.
  const asrLoveShift = [
    { text: 'to', startMs: 1229039, endMs: 1229200 },
    { text: 'something', startMs: 1229200, endMs: 1229480 },
    { text: 'that', startMs: 1229480, endMs: 1229600 },
    { text: 'people', startMs: 1229600, endMs: 1229880 },
    { text: 'really', startMs: 1229880, endMs: 1231080 },
    { text: 'love', startMs: 1232159, endMs: 1233159 },
    { text: 'Pinterest', startMs: 1233159, endMs: 1233559 },
    { text: 'is', startMs: 1233559, endMs: 1233640 },
    { text: 'a', startMs: 1233640, endMs: 1233799 },
    { text: 'network', startMs: 1233799, endMs: 1234720 },
  ];
  assert.equal(
    normalizer.normalize(asrLoveShift, { language: 'en' }).map((w) => w.text).join(' '),
    'To something that people really love Pinterest is a network'
  );

  const asrCompanyShift = [
    { text: 'to', startMs: 1194320, endMs: 1194440 },
    { text: 'be', startMs: 1194440, endMs: 1194559 },
    { text: 'right', startMs: 1194559, endMs: 1194679 },
    { text: 'for', startMs: 1194679, endMs: 1194799 },
    { text: 'your', startMs: 1194799, endMs: 1195999 },
    { text: 'company', startMs: 1196480, endMs: 1197480 },
    { text: 'Pinterest', startMs: 1197480, endMs: 1197919 },
    { text: 'right', startMs: 1197919, endMs: 1198039 },
    { text: 'now', startMs: 1198039, endMs: 1198200 },
    { text: 'is', startMs: 1198200, endMs: 1198280 },
  ];
  assert.equal(
    normalizer.normalize(asrCompanyShift, { language: 'en' }).map((w) => w.text).join(' '),
    'To be right for your company Pinterest right now is'
  );

  // Brief mid-sentence sound tags do not force capitalization on either punctuated or unpunctuated tracks.
  const unpunctuatedMidTag = [
    { text: 'i', startMs: 0, endMs: 100 },
    { text: 'went', startMs: 100, endMs: 250 },
    { text: '♪', startMs: 250, endMs: 350, standalone: true },
    { text: 'over', startMs: 350, endMs: 500 },
    { text: 'to', startMs: 500, endMs: 650 },
    { text: 'his', startMs: 650, endMs: 800 },
    { text: 'big', startMs: 800, endMs: 950 },
    { text: 'table', startMs: 950, endMs: 1150 },
  ];
  assert.equal(
    normalizer.normalize(unpunctuatedMidTag, { language: 'en' }).map((w) => w.text).join(' '),
    'I went ♪ over to his big table'
  );

  const parser = new Json3Parser();
  const cleaner = new Disfluency();
  const musicWords = cleaner.clean(parser.parseWords(clips.music, { asr: true }), { language: 'en' });
  const musicNorm = normalizer.normalize(musicWords, { language: 'en' }).map((w) => w.text).join(' ');
  assert.match(musicNorm, /I went over to his big table/);

  // Integrated cleaner -> normalizer: a paused sound tag dropped by Disfluency.clean
  // still capitalizes the next word, while plain silence without a tag does not.
  const cleanedPausedTag = cleaner.clean([
    { text: 'please', startMs: 0, endMs: 300 },
    { text: 'welcome', startMs: 300, endMs: 600 },
    { text: 'everybody', startMs: 600, endMs: 1000 },
    { text: '[Applause]', startMs: 1200, endMs: 4500 },
    { text: 'hello', startMs: 4500, endMs: 4800 },
    { text: 'there', startMs: 4800, endMs: 5100 },
    { text: 'because', startMs: 6600, endMs: 6900 }, // 1.5s plain silence stays lowercase
  ], { language: 'en', auto: true });
  assert.equal(
    normalizer.normalize(cleanedPausedTag, { language: 'en' }).map((w) => w.text).join(' '),
    'Please welcome everybody Hello there because'
  );

  // Even when a filler right after the dropped tag is also removed, the boundary survives.
  const cleanedTagAndFiller = cleaner.clean([
    { text: 'please', startMs: 0, endMs: 300 },
    { text: 'everybody', startMs: 300, endMs: 1000 },
    { text: '[Applause]', startMs: 1200, endMs: 4200 },
    { text: 'um', startMs: 4200, endMs: 4500 },
    { text: 'hello', startMs: 4500, endMs: 4800 },
  ], { language: 'en', auto: true });
  assert.equal(
    normalizer.normalize(cleanedTagAndFiller, { language: 'en' }).map((w) => w.text).join(' '),
    'Please everybody Hello'
  );
});

test('auto-translated tracks ignore synthetic word-onset spans when repairing mid-sentence capitals', () => {
  const slowTranslated = [
    { text: 'We', startMs: 14000, endMs: 14559 },
    { text: 'are', startMs: 14559, endMs: 16488 },
    { text: 'In', startMs: 16488, endMs: 17131 },
    { text: 'a', startMs: 17131, endMs: 17560 },
    { text: 'location', startMs: 17560, endMs: 18610 },
    { text: 'With', startMs: 18610, endMs: 19193 },
    { text: 'the', startMs: 19193, endMs: 19660 },
    { text: 'best', startMs: 19660, endMs: 20045 },
    { text: 'view', startMs: 20045, endMs: 20430 },
  ];
  assert.equal(
    normalizer.normalize(slowTranslated, { language: 'en', translated: true }).map((w) => w.text).join(' '),
    'We are in a location with the best view'
  );
});
