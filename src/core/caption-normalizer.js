(() => {
  'use strict';

  const loadDep = (key, path) => {
    if (globalThis.YTSC?.[key]) return globalThis.YTSC[key];
    if (typeof require !== 'undefined') return require(path)[key];
    throw new Error(`YTSC dependency missing: ${key}`);
  };

  const MAX_TAG_WORDS = 6;
  const PAUSE_MS = 600;
  const UNPUNCTUATED_PAUSE_MS = 1000;

  function estimatedSpokenMs(text) {
    const len = String(text || '').replace(/[^\p{L}\p{N}]/gu, '').length;
    return Math.min(550, Math.max(200, 100 + len * 50));
  }

  // Abbreviations that end with "." without ending a sentence.
  // Deliberately excludes words like "No." which commonly end real utterances.
  const ABBREVIATIONS = new Set([
    'dr', 'mr', 'mrs', 'ms', 'prof', 'sr', 'jr', 'st', 'vs', 'etc',
    'fig', 'vol', 'approx', 'inc', 'ltd', 'corp', 'dept', 'est', 'rev',
    'e.g', 'i.e', 'u.s', 'u.k', 'a.m', 'p.m',
  ]);

  // Language-independent acronyms that stay uppercase inside de-shouted runs.
  // Excludes short words that collide with ordinary words in common languages
  // (e.g. "us", "it", "in", "ai" = vi "who" / fr "have", "la" = fr/es "the").
  const UNIVERSAL_ACRONYMS = new Set([
    'TV', 'DVD', 'CD', 'DJ', 'HD', '4K', '3D', 'VR',
    'USA', 'UK', 'NYC', 'FBI', 'CIA', 'NASA', 'NATO',
    'CEO', 'CFO', 'CTO', 'COO', 'VIP', 'DIY', 'FAQ', 'GPS',
    'URL', 'PDF', 'API', 'SDK', 'CLI', 'CPU', 'GPU', 'RAM', 'ROM', 'SSD', 'USB',
    'HTML', 'CSS', 'SQL', 'JSON', 'XML', 'HTTP', 'HTTPS', 'DNS', 'VPN', 'SSH',
    'BBC', 'CNN', 'CBS', 'NBC', 'ABC', 'HBO', 'MTV', 'ESPN',
    'NBA', 'NFL', 'NHL', 'MLB', 'UFC', 'WWE', 'FIFA',
    'LED', 'LCD', 'OLED', 'ATM', 'PIN', 'SUV', 'DNA', 'RNA', 'HIV',
    'PTSD', 'ADHD', 'OCD', 'BMI', 'IQ',
  ]);
  const EN_ONLY_ACRONYMS = new Set(['AI', 'LA', 'DC', 'PR', 'HR', 'ER', 'VR', 'AR', 'OS', 'UI', 'UX', 'QA']);

  const EN_FIRST_PERSON = new Set(['i', "i'm", "i've", "i'll", "i'd", 'i’m', 'i’ve', 'i’ll', 'i’d']);

  // Common interjections that ASR often capitalizes mid-sentence after an
  // unpunctuated restart ("expen- Oh,", "suggest that Well,"); exclude them
  // from proper-noun learning so shouting runs don't restore them as Title Case.
  const INTERJECTIONS = new Set([
    'oh', 'well', 'yeah', 'yes', 'no', 'okay', 'ok', 'hey', 'hi', 'wow',
    'yay', 'aha', 'ugh', 'oops', 'uh', 'um', 'hmm', 'huh', 'nah', 'yep', 'nope',
    'ờ', 'ừ', 'à', 'ô', 'ôi', 'vâng', 'dạ', 'không', 'thôi',
    'ja', 'nein', 'na', 'ach', 'oh', 'naja', 'also', 'gut', 'klar',
  ]);

  // Closed-class words that auto-translation commonly capitalizes at cue boundaries
  // mid-sentence, and that are not proper nouns on their own (adjacent Title-Case
  // words like "The Matrix" are still preserved).
  const MID_LOWER_WORDS = new Map([
    ['en', new Set([
      'the', 'a', 'an', 'and', 'but', 'or', 'nor', 'yet', 'so', 'for',
      'of', 'to', 'in', 'on', 'at', 'by', 'from', 'with', 'about', 'into',
      'onto', 'over', 'under', 'through', 'between', 'without', 'during',
      'before', 'after', 'since', 'until', 'while', 'because', 'although',
      'though', 'unless', 'whether', 'if', 'when', 'where', 'why', 'how',
      'that', 'this', 'these', 'those', 'which', 'who', 'whom', 'whose', 'what',
      'is', 'am', 'are', 'was', 'were', 'be', 'been', 'being',
      'have', 'has', 'had', 'do', 'does', 'did',
      'would', 'shall', 'should', 'can', 'could', 'might', 'must',
      'not', 'you', 'your', 'yours', 'we', 'our', 'ours',
      'they', 'their', 'theirs', 'them', 'he', 'him', 'his', 'she', 'her', 'hers',
      'it', 'its', 'my', 'me', 'us', 'there', 'here', 'then', 'than', 'now',
      'just', 'only', 'also', 'very', 'too', 'even', 'still', 'already',
      'always', 'never', 'often', 'really', 'actually', 'basically', 'probably',
      'maybe', 'almost', 'quite', 'rather', 'instead', 'however', 'therefore',
      'otherwise', 'meanwhile', 'moreover', 'furthermore',
      'either', 'neither', 'both', 'each', 'every', 'some', 'any', 'many',
      'much', 'more', 'most', 'few', 'several', 'all', 'such', 'other', 'another',
      'same', 'own', 'out', 'up', 'down', 'off', 'away', 'back', 'again',
      'together', 'around', 'across', 'along', 'toward', 'towards', 'against',
      'within', 'among', 'per', 'via',
      "it's", "that's", "there's", "here's", "he's", "she's",
      "we're", "they're", "you're", "you've", "you'll", "you'd",
      "we've", "we'll", "we'd", "they've", "they'll", "they'd",
      "don't", "doesn't", "didn't", "won't", "wouldn't", "can't", "couldn't",
      "shouldn't", "isn't", "aren't", "wasn't", "weren't",
      "haven't", "hasn't", "hadn't", "let's", "what's", "who's", "where's", "when's", "why's", "how's",
    ])],
    ['vi', new Set([
      'và', 'nhưng', 'hoặc', 'hay', 'của', 'là', 'trong', 'cho', 'với', 'mà',
      'thì', 'nếu', 'vì', 'khi', 'nên', 'để', 'đã', 'đang', 'sẽ', 'không',
      'cũng', 'rất', 'này', 'đó', 'kia', 'những', 'các', 'một', 'như', 'về',
      'từ', 'đến', 'tại', 'theo', 'bởi', 'giữa', 'trước', 'sau', 'vẫn', 'chỉ',
      'còn', 'lại', 'nữa', 'được', 'bị', 'phải', 'có', 'thể', 'rằng', 'tuy',
    ])],
  ]);

  const OPENING_MARKS = /^["'“‘«(（「『¿¡]+/u;
  const TRAILING_CLOSERS = /["'»”’)\]}）」』]+$/u;
  const CAMEL_CASE = /^\p{Ll}\p{Lu}/u;
  const URL_OR_HANDLE = /^(?:https?:\/\/|www\.|[@#])/i;

  function resolveLocale(language) {
    const tag = String(language || '').trim().replaceAll('_', '-');
    if (!tag) return undefined;
    try {
      ''.toLocaleLowerCase(tag);
      return tag;
    } catch {
      return undefined;
    }
  }

  function toLower(text, locale) {
    return locale ? text.toLocaleLowerCase(locale) : text.toLocaleLowerCase();
  }

  function toUpper(text, locale) {
    return locale ? text.toLocaleUpperCase(locale) : text.toLocaleUpperCase();
  }

  function capitalizeFirstLetter(text, locale) {
    return text.replace(/\p{L}/u, (ch) => toUpper(ch, locale));
  }

  function splitToken(text) {
    const match = text.match(/^([^\p{L}\p{N}]*)([\s\S]*?)([^\p{L}\p{N}]*)$/u);
    if (!match) return { lead: '', core: text, trail: '' };
    return { lead: match[1], core: match[2], trail: match[3] };
  }

  function lettersOf(text) {
    return text.replace(/[^\p{L}]/gu, '');
  }

  function isAllCapsLetters(letters) {
    return letters.length > 0 && /\p{Lu}/u.test(letters) && !/\p{Ll}/u.test(letters);
  }

  function isTitleCaseCore(core) {
    const letters = lettersOf(core);
    if (letters.length < 2) return false;
    const [first, ...rest] = [...letters];
    return /\p{Lu}/u.test(first) && rest.some((c) => /\p{Ll}/u.test(c)) && !rest.some((c) => /\p{Lu}/u.test(c));
  }

  function isMixedCaseCore(core) {
    const letters = [...lettersOf(core)];
    if (letters.length < 2) return false;
    return letters.some((c) => /\p{Ll}/u.test(c)) && letters.slice(1).some((c) => /\p{Lu}/u.test(c));
  }

  function isKnownAcronym(core, baseLang) {
    const clean = core.replace(/\./g, '');
    if (UNIVERSAL_ACRONYMS.has(clean)) return true;
    return baseLang === 'en' && EN_ONLY_ACRONYMS.has(clean);
  }

  function isAbbreviation(text) {
    const body = text.replace(TRAILING_CLOSERS, '');
    if (!body.endsWith('.')) return false;
    // Dotted initialisms like "U.S." or "Ph.D."
    if (/^(?:\p{L}\.){2,}$/u.test(body.replace(OPENING_MARKS, ''))) return true;
    const stem = body.replace(OPENING_MARKS, '').slice(0, -1).toLowerCase();
    return ABBREVIATIONS.has(stem);
  }

  /**
   * Normalizes erratic casing and punctuation in auto-generated (ASR) and
   * auto-translated captions: de-shouts broadcast ALL-CAPS bursts (restoring
   * proper nouns and acronyms from the same video's normal-cased words),
   * repairs lowercase sentence starts, cleans colliding punctuation, and
   * fixes mid-sentence cue-boundary capitals in auto-translations.
   * Pure, no DOM. Single responsibility: ASR / auto-translate text normalization.
   */
  class CaptionNormalizer {
    constructor({ textUtils = null } = {}) {
      this.text = textUtils || loadDep('TextUtils', './text-utils.js');
    }

    /**
     * Returns a normalized word list, reusing unchanged word objects.
     * @param {Array<Object>} words timed words { text, startMs, endMs, ... }
     * @param {Object} [options]
     * @param {string} [options.language] BCP-47 language code of displayed captions
     * @param {boolean} [options.translated=false] true for YouTube `tlang=` tracks
     * @param {Object} [options.previousWord=null] preceding word (live chunks)
     */
    normalize(words, { language = '', translated = false, previousWord = null } = {}) {
      if (!Array.isArray(words) || !words.length) return [];
      const locale = resolveLocale(language);
      const baseLang = String(language || '').trim().toLowerCase().split(/[-_]/)[0];

      // Mark "[…]" sound tags so they are never modified or counted in runs.
      const inTag = new Uint8Array(words.length);
      for (let i = 0; i < words.length; i++) {
        if (words[i].standalone) continue;
        const end = this.text.soundTagEnd(words, i, MAX_TAG_WORDS);
        if (end >= i) {
          for (let j = i; j <= end; j++) inTag[j] = 1;
          i = end;
        }
      }

      // Pass 1: clean malformed/colliding punctuation.
      const texts = words.map((word, i) =>
        inTag[i] || word.standalone ? word.text : this._cleanPunctuation(word.text)
      );

      // Pass 2: locate ALL-CAPS shouting runs (preserving acronyms and short pairs like "US FDA").
      const shouting = this._detectShouting(words, texts, inTag, baseLang, locale);

      // Pass 3: build per-video self-lexicon from normal-cased words outside shouting runs.
      const lexicon = this._buildLexicon(words, texts, inTag, shouting, baseLang, locale, previousWord);

      // Promote isolated ALL-CAPS words in shouting tracks when seen in normal case elsewhere.
      this._expandIsolatedShouts(words, texts, inTag, shouting, lexicon, baseLang, locale);

      // Pass 4: restore casing for shouting runs, repair sentence starts, and clean
      // mid-sentence cue-boundary capitals on auto-translated tracks.
      const stops = texts.reduce((n, t, idx) =>
        n + (!inTag[idx] && !words[idx].standalone && this.text.sentenceIsComplete(t) ? 1 : 0), 0);
      const unpunctuated = words.length >= 8 && stops * 50 < words.length;
      const midLower = translated && baseLang !== 'de' ? MID_LOWER_WORDS.get(baseLang) : null;
      const out = new Array(words.length);
      let prev = previousWord || null;
      let sawTag = false;

      for (let i = 0; i < words.length; i++) {
        const word = words[i];
        if (inTag[i] || word.standalone) {
          sawTag = true;
          out[i] = word;
          continue;
        }

        let text = texts[i];
        const prevText = prev?.text || '';
        const afterStop = Boolean(prev && this.text.sentenceIsComplete(prevText) && !isAbbreviation(prevText));
        const rawGap = prev && Number.isFinite(word.startMs) && Number.isFinite(prev.endMs)
          ? word.startMs - prev.endMs
          : 0;
        const onsetGap = prev && !prev.estimated && !word.estimated &&
          Number.isFinite(prev.startMs) && Number.isFinite(word.startMs) && prev.endMs > prev.startMs
          ? Math.max(0, word.startMs - prev.startMs - estimatedSpokenMs(prevText))
          : 0;
        const gapMs = Math.max(rawGap, onsetGap);
        const afterSpeaker = Boolean(word.speakerStart && (!prev || afterStop || gapMs >= PAUSE_MS));
        const afterTag = Boolean(sawTag && (unpunctuated || rawGap >= PAUSE_MS));
        const afterLongPause = Boolean(unpunctuated && prev && gapMs >= UNPUNCTUATED_PAUSE_MS);
        const startsSentence = !prev || afterStop || afterSpeaker || afterTag || afterLongPause;
        sawTag = false;

        if (shouting[i]) {
          // Inside a de-shouted run, a speaker marker (`>> `) opens a new turn.
          text = this._restoreShoutWord(text, {
            startsSentence: startsSentence || Boolean(word.speakerStart),
            lexicon,
            baseLang,
            locale,
          });
        } else {
          text = this._repairNormalWord(text, {
            index: i,
            words,
            texts,
            inTag,
            shouting,
            prev,
            prevText,
            startsSentence,
            gapMs,
            midLower,
            baseLang,
            locale,
          });
        }

        const result = text === word.text ? word : { ...word, text };
        out[i] = result;
        prev = result;
      }

      return out;
    }

    /** Clean colliding/doubled punctuation while preserving ellipses, "?!" and tags. */
    _cleanPunctuation(text) {
      if (!text) return text;
      // Strip stray leading comma/semicolon directly glued before a letter (",and" -> "and").
      let out = text.replace(/^([,，;；]+)(?=\p{L})/u, '');
      // Split off trailing closing quotes/brackets so terminal marks inside are repaired cleanly.
      const closeMatch = out.match(TRAILING_CLOSERS);
      const closers = closeMatch ? closeMatch[0] : '';
      let body = closers ? out.slice(0, -closers.length) : out;
      // Collapse repeated commas/semicolons and 2-dot typos (keep 3+ dot ellipses).
      body = body
        .replace(/,{2,}$/u, ',')
        .replace(/，{2,}$/u, '，')
        .replace(/;{2,}$/u, ';')
        .replace(/(?<!\.)\.\.(?!\.)$/u, '.');
      // Resolve colliding punctuation pairs like ",." ".," "?," ",?" "!," ",!" "?." ".?" "!." ".!".
      body = body
        .replace(/(?:,\.|\.,)$/u, '.')
        .replace(/(?:,\?|\?,|(?<!\.)\.\?|\?\.)$/u, '?')
        .replace(/(?:,!|!,|(?<!\.)\.!|!\.)$/u, '!');
      return body + closers;
    }

    /** Marks indices belonging to multi-word ALL-CAPS shouting runs. */
    _detectShouting(words, texts, inTag, baseLang, locale) {
      const shouting = new Uint8Array(words.length);
      const isUpperToken = new Uint8Array(words.length);
      const isMultiUpper = new Uint8Array(words.length);
      const isBridge = new Uint8Array(words.length);

      for (let i = 0; i < words.length; i++) {
        if (inTag[i] || words[i].standalone) continue;
        const letters = lettersOf(texts[i]);
        if (isAllCapsLetters(letters)) {
          isUpperToken[i] = 1;
          if (letters.length >= 2) isMultiUpper[i] = 1;
        } else if (!letters.length && /\p{N}/u.test(texts[i])) {
          isBridge[i] = 1;
        }
      }

      // Quick frequency check of lowercase occurrences so 2-word runs like "NO MORE"
      // can be told apart from genuine acronym pairs like "US FDA".
      const lowerSeen = new Set();
      for (let i = 0; i < words.length; i++) {
        if (inTag[i] || words[i].standalone || isUpperToken[i]) continue;
        const { core } = splitToken(texts[i]);
        if (core && /\p{Ll}/u.test(core)) lowerSeen.add(toLower(core, locale));
      }

      let i = 0;
      while (i < words.length) {
        if (!isUpperToken[i]) { i++; continue; }
        let start = i;
        let end = i;
        while (end + 1 < words.length && (isUpperToken[end + 1] || isBridge[end + 1])) end++;
        while (end > start && isBridge[end]) end--;

        let multiCount = 0;
        let nonAcronymMulti = 0;
        let hasLongOrContraction = false;
        let hasLowerSeen = false;
        let commonCount = 0;
        const commonWords = MID_LOWER_WORDS.get(baseLang);
        for (let j = start; j <= end; j++) {
          if (!isMultiUpper[j]) continue;
          multiCount++;
          const { core } = splitToken(texts[j]);
          const letters = lettersOf(core);
          const lower = toLower(core, locale);
          if (!isKnownAcronym(core, baseLang)) nonAcronymMulti++;
          if (letters.length >= 5 || /['’]/.test(core)) hasLongOrContraction = true;
          if (lowerSeen.has(lower)) hasLowerSeen = true;
          if (commonWords?.has(lower) || INTERJECTIONS.has(lower)) commonCount++;
        }

        const isShoutRun = nonAcronymMulti > 0 && (
          multiCount >= 3 ||
          (multiCount === 2 && (
            hasLongOrContraction || hasLowerSeen || (nonAcronymMulti === 2 && commonCount === 2)
          ))
        );

        if (isShoutRun) {
          for (let j = start; j <= end; j++) {
            if (isUpperToken[j]) shouting[j] = 1;
          }
        }
        i = end + 1;
      }

      return shouting;
    }

    /**
     * Learns casing of recurring words from normal-cased parts of the same video:
     * proper nouns ("Alabama", "Scotland"), acronyms ("DVD", "LA"), and mixed-case
     * names ("YouTube", "iPhone").
     */
    _buildLexicon(words, texts, inTag, shouting, baseLang, locale, previousWord) {
      const lexicon = new Map();
      const nonProper = MID_LOWER_WORDS.get(baseLang);
      let prev = previousWord || null;

      for (let i = 0; i < words.length; i++) {
        const word = words[i];
        if (inTag[i] || word.standalone) continue;
        const text = texts[i];
        if (!shouting[i]) {
          const { lead, core } = splitToken(text);
          const letters = lettersOf(core);
          if (letters.length) {
            const key = toLower(core, locale);
            let entry = lexicon.get(key);
            if (!entry) {
              entry = { lower: 0, midTitle: 0, allCaps: 0, titleForm: '', mixed: '' };
              lexicon.set(key, entry);
            }
            const prevText = prev?.text || '';
            const afterStop = Boolean(prev && this.text.sentenceIsComplete(prevText) && !isAbbreviation(prevText));
            const afterDash = /[-—–]$/u.test(prevText.replace(TRAILING_CLOSERS, ''));
            const gapMs = prev && Number.isFinite(word.startMs) && Number.isFinite(prev.endMs)
              ? word.startMs - prev.endMs
              : 0;
            const sentenceInitial = !prev || afterStop || afterDash || gapMs >= PAUSE_MS ||
              Boolean(word.speakerStart) || OPENING_MARKS.test(lead);

            if (isMixedCaseCore(core)) {
              entry.mixed = core;
            } else if (isAllCapsLetters(letters) && letters.length >= 2) {
              entry.allCaps++;
            } else if (!/\p{Lu}/u.test(letters)) {
              entry.lower++;
            } else if (isTitleCaseCore(core) && !sentenceInitial && !INTERJECTIONS.has(key) && !nonProper?.has(key)) {
              entry.midTitle++;
              entry.titleForm = core;
            }
          }
        }
        prev = { ...word, text };
      }
      return lexicon;
    }

    /**
     * When a track already has shouting runs, also de-shout isolated ALL-CAPS
     * words (>= 4 letters) that appear in normal case elsewhere in the track.
     */
    _expandIsolatedShouts(words, texts, inTag, shouting, lexicon, baseLang, locale) {
      let shoutCount = 0;
      for (let i = 0; i < shouting.length; i++) if (shouting[i]) shoutCount++;
      if (shoutCount < 3) return;

      for (let i = 0; i < words.length; i++) {
        if (inTag[i] || words[i].standalone || shouting[i]) continue;
        const { core } = splitToken(texts[i]);
        const letters = lettersOf(core);
        if (letters.length < 4 || !isAllCapsLetters(letters) || isKnownAcronym(core, baseLang)) continue;
        const lex = lexicon.get(toLower(core, locale));
        if (lex && (lex.lower > 0 || lex.midTitle > 0)) shouting[i] = 1;
      }
    }

    _restoreShoutWord(text, { startsSentence, lexicon, baseLang, locale }) {
      const { lead, core, trail } = splitToken(text);
      if (!core) return text;
      const key = toLower(core, locale);
      const lex = lexicon.get(key);
      let restored;

      if (lex?.mixed) {
        restored = lex.mixed;
      } else if (lex && lex.allCaps > 0 && lex.lower === 0 && lex.midTitle === 0) {
        restored = core;
      } else if (lex && lex.midTitle > lex.lower) {
        restored = lex.titleForm;
      } else if (isKnownAcronym(core, baseLang)) {
        restored = core;
      } else if (baseLang === 'en' && EN_FIRST_PERSON.has(key)) {
        restored = capitalizeFirstLetter(key, locale);
      } else {
        restored = key;
      }

      if (startsSentence && !CAMEL_CASE.test(restored) && !URL_OR_HANDLE.test(restored)) {
        restored = capitalizeFirstLetter(restored, locale);
      }
      return lead + restored + trail;
    }

    _repairNormalWord(text, {
      index, words, texts, inTag, shouting, prev, prevText, startsSentence, gapMs, midLower, baseLang, locale,
    }) {
      const { lead, core, trail } = splitToken(text);
      if (!core || URL_OR_HANDLE.test(core)) return text;
      const key = toLower(core, locale);

      // English first-person "i" / "i'm" / "i've" / "i'll" / "i'd" is always capitalized.
      if (baseLang === 'en' && EN_FIRST_PERSON.has(key) && core[0] === 'i') {
        return lead + capitalizeFirstLetter(core, locale) + trail;
      }

      // Repair lowercase sentence starts (skip camelCase brands like "iPhone").
      if (startsSentence) {
        if (/^\p{Ll}/u.test(core) && !CAMEL_CASE.test(core)) {
          return lead + capitalizeFirstLetter(core, locale) + trail;
        }
        return text;
      }

      // Auto-translated tracks often capitalize the first word of a continuation
      // cue mid-sentence. Lowercase closed-class function words unless adjacent
      // to another capitalized word (preserving titles like "The Matrix").
      if (midLower && !words[index].speakerStart && !words[index].cueStart &&
        gapMs < PAUSE_MS && !OPENING_MARKS.test(lead) &&
        !/[:—–-]$/u.test(prevText.replace(TRAILING_CLOSERS, '')) &&
        isTitleCaseCore(core) && midLower.has(key)) {
        const nextIdx = this._nextRealIndex(words, inTag, index + 1);
        const nextCore = nextIdx >= 0 && !shouting[nextIdx] ? splitToken(texts[nextIdx]).core : '';
        const prevCore = prev ? splitToken(prevText).core : '';
        const prevIsMidCap = Boolean(prev && isTitleCaseCore(prevCore) && !midLower.has(toLower(prevCore, locale)));
        const nextIsTitle = Boolean(nextCore && isTitleCaseCore(nextCore));
        if (!prevIsMidCap && !nextIsTitle) {
          return lead + toLower(core, locale) + trail;
        }
      }

      return text;
    }

    _nextRealIndex(words, inTag, from) {
      for (let i = from; i < words.length; i++) {
        if (!inTag[i] && !words[i].standalone) return i;
      }
      return -1;
    }
  }

  const api = { CaptionNormalizer };
  globalThis.YTSC = Object.assign(globalThis.YTSC || {}, api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
