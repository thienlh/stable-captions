(() => {
  'use strict';

  const loadDep = (key, path) => {
    if (globalThis.YTSC?.[key]) return globalThis.YTSC[key];
    if (typeof require !== 'undefined') return require(path)[key];
    throw new Error(`YTSC dependency missing: ${key}`);
  };

  const MAX_TAG_WORDS = 6;
  const PAUSE_MS = 600;

  /**
   * Approximate spoken duration from letter/digit count, clamped to 200–550 ms.
   * Word onset gaps minus this estimate reveal pauses that ASR can hide by
   * stretching the previous word's endMs across the following silence.
   */
  function estimatedSpokenMs(text) {
    if (!text) return 200;
    const s = typeof text === 'string' ? text : String(text);
    let len = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c >= 128) {
        len = s.replace(/[^\p{L}\p{N}]/gu, '').length;
        break;
      }
      if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57)) len++;
    }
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
  const SPECIAL_CASE_LANGS = new Set(['tr', 'az', 'lt', 'el']);

  const isAsciiUpper = (c) => c >= 65 && c <= 90;
  const isAsciiLower = (c) => c >= 97 && c <= 122;
  const isAsciiDigit = (c) => c >= 48 && c <= 57;
  const isAsciiAlnum = (c) => isAsciiLower(c) || isAsciiUpper(c) || isAsciiDigit(c);

  function resolveLocale(language, baseLang) {
    if (!SPECIAL_CASE_LANGS.has(baseLang)) return undefined;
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
    return locale ? text.toLocaleLowerCase(locale) : text.toLowerCase();
  }

  function toUpper(text, locale) {
    return locale ? text.toLocaleUpperCase(locale) : text.toUpperCase();
  }

  function capitalizeFirstLetter(text, locale) {
    if (!text) return text;
    const c0 = text.charCodeAt(0);
    if (isAsciiLower(c0) && !locale) return String.fromCharCode(c0 - 32) + text.slice(1);
    if (isAsciiUpper(c0)) return text;
    return text.replace(/\p{L}/u, (ch) => toUpper(ch, locale));
  }

  function splitToken(text) {
    const len = text.length;
    if (!len) return { lead: '', core: '', trail: '' };
    // Fast path for ASCII-bounded tokens (avoids Unicode regex).
    let start = 0;
    while (start < len) {
      const c = text.charCodeAt(start);
      if (c >= 128) {
        const match = text.match(/^([^\p{L}\p{N}]*)([\s\S]*?)([^\p{L}\p{N}]*)$/u);
        return match ? { lead: match[1], core: match[2], trail: match[3] } : { lead: '', core: text, trail: '' };
      }
      if (isAsciiAlnum(c)) break;
      start++;
    }
    let end = len;
    while (end > start) {
      const c = text.charCodeAt(end - 1);
      if (c >= 128) {
        const match = text.match(/^([^\p{L}\p{N}]*)([\s\S]*?)([^\p{L}\p{N}]*)$/u);
        return match ? { lead: match[1], core: match[2], trail: match[3] } : { lead: '', core: text, trail: '' };
      }
      if (isAsciiAlnum(c)) break;
      end--;
    }
    if (start === 0 && end === len) return { lead: '', core: text, trail: '' };
    return {
      lead: start ? text.slice(0, start) : '',
      core: start < end ? text.slice(start, end) : '',
      trail: end < len ? text.slice(end) : '',
    };
  }

  /**
   * Classifies casing and letter count of `text` in a single ASCII pass, falling back
   * to Unicode helpers only when non-ASCII characters appear.
   * Returns { letterCount, allCaps, allLower, title, mixed, hasDigit }.
   */
  function classifyText(text) {
    let letterCount = 0;
    let upperCount = 0;
    let lowerCount = 0;
    let firstIsUpper = false;
    let restHasUpper = false;
    let hasDigit = false;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c >= 128) {
        const letters = lettersOf(text);
        const len = [...letters].length;
        const allCaps = isAllCapsLetters(letters);
        const allLower = len > 0 && !/\p{Lu}/u.test(letters);
        const title = !allCaps && !allLower && isTitleCaseCore(text);
        const mixed = !allCaps && !allLower && !title && isMixedCaseCore(text);
        return { letterCount: len, allCaps, allLower, title, mixed, hasDigit: /\p{N}/u.test(text) };
      }
      if (isAsciiUpper(c)) {
        if (letterCount === 0) firstIsUpper = true;
        else restHasUpper = true;
        letterCount++;
        upperCount++;
      } else if (isAsciiLower(c)) {
        letterCount++;
        lowerCount++;
      } else if (isAsciiDigit(c)) {
        hasDigit = true;
      }
    }
    const allCaps = letterCount > 0 && upperCount > 0 && lowerCount === 0;
    const allLower = letterCount > 0 && upperCount === 0;
    const title = letterCount >= 2 && firstIsUpper && lowerCount > 0 && !restHasUpper;
    const mixed = letterCount >= 2 && lowerCount > 0 && restHasUpper;
    return { letterCount, allCaps, allLower, title, mixed, hasDigit };
  }

  function lettersOf(text) {
    return text.replace(/[^\p{L}]/gu, '');
  }

  function isAllCapsLetters(letters) {
    return letters.length > 0 && /\p{Lu}/u.test(letters) && !/\p{Ll}/u.test(letters);
  }

  function isTitleCaseCore(core) {
    if (core.length < 2) return false;
    // Fast ASCII check.
    let letterCount = 0;
    let firstUpper = false;
    let lowerCount = 0;
    for (let i = 0; i < core.length; i++) {
      const c = core.charCodeAt(i);
      if (c >= 128) {
        const letters = lettersOf(core);
        if (letters.length < 2) return false;
        const [first, ...rest] = [...letters];
        return /\p{Lu}/u.test(first) && rest.some((ch) => /\p{Ll}/u.test(ch)) && !rest.some((ch) => /\p{Lu}/u.test(ch));
      }
      if (isAsciiUpper(c)) {
        if (letterCount === 0) firstUpper = true;
        else return false;
        letterCount++;
      } else if (isAsciiLower(c)) {
        if (letterCount === 0) return false;
        lowerCount++;
        letterCount++;
      }
    }
    return letterCount >= 2 && firstUpper && lowerCount > 0;
  }

  function isMixedCaseCore(core) {
    const letters = [...lettersOf(core)];
    if (letters.length < 2) return false;
    return letters.some((c) => /\p{Ll}/u.test(c)) && letters.slice(1).some((c) => /\p{Lu}/u.test(c));
  }

  function isKnownAcronym(core, baseLang) {
    const clean = core.indexOf('.') === -1 ? core : core.replace(/\./g, '');
    if (UNIVERSAL_ACRONYMS.has(clean)) return true;
    return baseLang === 'en' && EN_ONLY_ACRONYMS.has(clean);
  }

  function isAbbreviation(text) {
    if (!text) return false;
    const last = text.charCodeAt(text.length - 1);
    // Must end with "." or a closing quote/bracket after ".".
    if (last !== 46 && isAsciiAlnum(last)) return false;
    const body = last === 46 ? text : text.replace(TRAILING_CLOSERS, '');
    if (!body.endsWith('.')) return false;
    const trimmed = OPENING_MARKS.test(body) ? body.replace(OPENING_MARKS, '') : body;
    // Dotted initialisms like "U.S." or "Ph.D."
    if (/^(?:\p{L}\.){2,}$/u.test(trimmed)) return true;
    const stem = trimmed.slice(0, -1).toLowerCase();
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
     * @param {WeakSet<Object>} [options.afterTag] words following a sound tag dropped by Disfluency.clean
     */
    normalize(words, { language = '', translated = false, previousWord = null, afterTag = null } = {}) {
      if (!Array.isArray(words) || !words.length) return [];
      const baseLang = String(language || '').trim().toLowerCase().split(/[-_]/)[0];
      const locale = resolveLocale(language, baseLang);
      const nWords = words.length;

      // Mark "[…]" sound tags so they are never modified or counted in runs.
      const inTag = new Uint8Array(nWords);
      for (let i = 0; i < nWords; i++) {
        const w = words[i];
        if (w.standalone || w.text.charCodeAt(0) !== 91) continue;
        const end = this.text.soundTagEnd(words, i, MAX_TAG_WORDS);
        if (end >= i) {
          for (let j = i; j <= end; j++) inTag[j] = 1;
          i = end;
        }
      }

      // Pass 1: clean malformed/colliding punctuation.
      const texts = new Array(nWords);
      for (let i = 0; i < nWords; i++) {
        const w = words[i];
        texts[i] = (inTag[i] || w.standalone) ? w.text : this._cleanPunctuation(w.text);
      }

      // Pass 2: locate ALL-CAPS shouting runs (preserving acronyms and short pairs like "US FDA").
      const { shouting, shoutCount } = this._detectShouting(words, texts, inTag, baseLang, locale);

      // Pass 3: build per-video self-lexicon only when shouting runs actually exist.
      let lexicon = null;
      if (shoutCount > 0) {
        lexicon = this._buildLexicon(words, texts, inTag, shouting, baseLang, locale, previousWord);
        if (shoutCount >= 3) {
          this._expandIsolatedShouts(words, texts, inTag, shouting, lexicon, baseLang, locale);
        }
      }

      // Pass 4: restore casing for shouting runs, repair sentence starts, and clean
      // mid-sentence cue-boundary capitals on auto-translated tracks.
      const midLower = translated && baseLang !== 'de' ? MID_LOWER_WORDS.get(baseLang) : null;
      const droppedTagBefore = afterTag || globalThis.YTSC?.Disfluency?._afterTag?.get(words) || null;
      const out = new Array(nWords);
      let prev = previousWord || null;
      let sawTag = false;

      for (let i = 0; i < nWords; i++) {
        const word = words[i];
        if (inTag[i] || word.standalone) {
          sawTag = true;
          out[i] = word;
          continue;
        }

        let text = texts[i];
        const prevText = prev ? prev.text : '';
        const afterStop = Boolean(prev && this.text.sentenceIsComplete(prevText) && !isAbbreviation(prevText));
        const rawGap = prev && Number.isFinite(word.startMs) && Number.isFinite(prev.endMs)
          ? word.startMs - prev.endMs
          : 0;
        let gapMs = rawGap;
        if (!translated && prev && !prev.estimated && !word.estimated &&
          Number.isFinite(prev.startMs) && Number.isFinite(word.startMs) && prev.endMs > prev.startMs) {
          const onsetGap = word.startMs - prev.startMs - estimatedSpokenMs(prevText);
          if (onsetGap > gapMs) gapMs = onsetGap;
        }
        const afterSpeaker = Boolean(word.speakerStart && (!prev || afterStop || gapMs >= PAUSE_MS));
        const afterTagBoundary = Boolean((sawTag || droppedTagBefore?.has(word)) && rawGap >= PAUSE_MS);
        const startsSentence = !prev || afterStop || afterSpeaker || afterTagBoundary;
        sawTag = false;

        if (shouting?.[i]) {
          // Inside a de-shouted run, a speaker marker (`>> `) opens a new turn.
          text = this._restoreShoutWord(text, startsSentence || Boolean(word.speakerStart), lexicon, baseLang, locale);
        } else {
          text = this._repairNormalWord(
            text, i, words, texts, inTag, shouting, prev, prevText, startsSentence, gapMs, midLower, baseLang, locale
          );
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
      const first = text.charCodeAt(0);
      const last = text.charCodeAt(text.length - 1);
      // Fast path: plain alphanumeric-bounded word has no leading/trailing punctuation to repair.
      if (isAsciiAlnum(first) && isAsciiAlnum(last)) return text;
      // Strip stray leading comma/semicolon directly glued before a letter (",and" -> "and").
      let out = (first === 44 || first === 59 || first === 0xff0c || first === 0xff1b)
        ? text.replace(/^([,，;；]+)(?=\p{L})/u, '')
        : text;
      if (isAsciiAlnum(out.charCodeAt(out.length - 1))) return out;
      // Split off trailing closing quotes/brackets so terminal marks inside are repaired cleanly.
      const closeMatch = out.match(TRAILING_CLOSERS);
      const closers = closeMatch ? closeMatch[0] : '';
      let body = closers ? out.slice(0, -closers.length) : out;
      if (!body || isAsciiAlnum(body.charCodeAt(body.length - 1))) return out;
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
      const nWords = words.length;
      // Bitmask: 1 = upper token, 2 = multi-letter upper, 4 = numeric bridge.
      const flags = new Uint8Array(nWords);
      let multiUpperTotal = 0;

      for (let i = 0; i < nWords; i++) {
        if (inTag[i] || words[i].standalone) continue;
        const info = classifyText(texts[i]);
        if (info.allCaps) {
          let f = 1;
          if (info.letterCount >= 2) {
            f |= 2;
            multiUpperTotal++;
          }
          flags[i] = f;
        } else if (info.letterCount === 0 && info.hasDigit) {
          flags[i] = 4;
        }
      }

      if (multiUpperTotal < 2) return { shouting: null, shoutCount: 0 };

      const shouting = new Uint8Array(nWords);
      // Quick frequency check of lowercase occurrences so 2-word runs like "NO MORE"
      // can be told apart from genuine acronym pairs like "US FDA".
      const lowerSeen = new Set();
      for (let i = 0; i < nWords; i++) {
        if (inTag[i] || words[i].standalone || (flags[i] & 1)) continue;
        const { core } = splitToken(texts[i]);
        if (!core) continue;
        // Has at least one lowercase letter.
        const info = classifyText(core);
        if (info.letterCount > 0 && !info.allCaps) lowerSeen.add(toLower(core, locale));
      }

      const commonWords = MID_LOWER_WORDS.get(baseLang);
      let shoutCount = 0;
      let i = 0;
      while (i < nWords) {
        if (!(flags[i] & 1)) { i++; continue; }
        let start = i;
        let end = i;
        while (end + 1 < nWords && (flags[end + 1] & 5)) end++;
        while (end > start && (flags[end] & 4)) end--;

        let multiCount = 0;
        let nonAcronymMulti = 0;
        let hasLongOrContraction = false;
        let hasLowerSeen = false;
        let commonCount = 0;
        for (let j = start; j <= end; j++) {
          if (!(flags[j] & 2)) continue;
          multiCount++;
          const { core } = splitToken(texts[j]);
          const info = classifyText(core);
          const lower = toLower(core, locale);
          if (!isKnownAcronym(core, baseLang)) nonAcronymMulti++;
          if (info.letterCount >= 5 || core.indexOf("'") !== -1 || core.indexOf('’') !== -1) hasLongOrContraction = true;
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
            if (flags[j] & 1) {
              shouting[j] = 1;
              shoutCount++;
            }
          }
        }
        i = end + 1;
      }

      return { shouting: shoutCount ? shouting : null, shoutCount };
    }

    /**
     * Learns casing of recurring words from normal-cased parts of the same video:
     * proper nouns ("Alabama", "Scotland"), acronyms ("DVD", "LA"), and mixed-case
     * names ("YouTube", "iPhone").
     */
    _buildLexicon(words, texts, inTag, shouting, baseLang, locale, previousWord) {
      const lexicon = new Map();
      const nonProper = MID_LOWER_WORDS.get(baseLang);
      let prevWord = previousWord || null;
      let prevText = previousWord ? previousWord.text : '';

      for (let i = 0; i < words.length; i++) {
        const word = words[i];
        if (inTag[i] || word.standalone) continue;
        const text = texts[i];
        if (!shouting[i]) {
          const { lead, core } = splitToken(text);
          const info = classifyText(core);
          if (info.letterCount) {
            const key = toLower(core, locale);
            let entry = lexicon.get(key);
            if (!entry) {
              entry = { lower: 0, midTitle: 0, allCaps: 0, titleForm: '', mixed: '' };
              lexicon.set(key, entry);
            }
            if (info.mixed) {
              entry.mixed = core;
            } else if (info.allCaps && info.letterCount >= 2) {
              entry.allCaps++;
            } else if (info.allLower) {
              entry.lower++;
            } else if (info.title && !INTERJECTIONS.has(key) && !nonProper?.has(key)) {
              const afterStop = Boolean(prevWord && this.text.sentenceIsComplete(prevText) && !isAbbreviation(prevText));
              const afterDash = Boolean(prevText) && /[-—–]$/u.test(prevText.replace(TRAILING_CLOSERS, ''));
              const gapMs = prevWord && Number.isFinite(word.startMs) && Number.isFinite(prevWord.endMs)
                ? word.startMs - prevWord.endMs
                : 0;
              const sentenceInitial = !prevWord || afterStop || afterDash || gapMs >= PAUSE_MS ||
                Boolean(word.speakerStart) || (Boolean(lead) && OPENING_MARKS.test(lead));
              if (!sentenceInitial) {
                entry.midTitle++;
                entry.titleForm = core;
              }
            }
          }
        }
        prevWord = word;
        prevText = text;
      }
      return lexicon;
    }

    /**
     * When a track already has shouting runs, also de-shout isolated ALL-CAPS
     * words (>= 4 letters) that appear in normal case elsewhere in the track.
     */
    _expandIsolatedShouts(words, texts, inTag, shouting, lexicon, baseLang, locale) {
      for (let i = 0; i < words.length; i++) {
        if (inTag[i] || words[i].standalone || shouting[i]) continue;
        const text = texts[i];
        if (text.length < 4) continue;
        const { core } = splitToken(text);
        if (core.length < 4) continue;
        const info = classifyText(core);
        if (info.letterCount < 4 || !info.allCaps || isKnownAcronym(core, baseLang)) continue;
        const lex = lexicon.get(toLower(core, locale));
        if (lex && (lex.lower > 0 || lex.midTitle > 0)) shouting[i] = 1;
      }
    }

    _restoreShoutWord(text, startsSentence, lexicon, baseLang, locale) {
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

    _repairNormalWord(
      text, index, words, texts, inTag, shouting, prev, prevText, startsSentence, gapMs, midLower, baseLang, locale
    ) {
      // Ultra-fast skip for the most common case: mid-sentence lowercase ASCII word (not "i" / "i'...")
      // when there's no sentence-start repair or auto-translate title-case repair needed.
      const c0 = text.charCodeAt(0);
      if (!startsSentence && isAsciiLower(c0)) {
        if (baseLang !== 'en' || c0 !== 105 || (text.length > 1 && text.charCodeAt(1) !== 39 && text.charCodeAt(1) !== 8217 && isAsciiAlnum(text.charCodeAt(1)))) {
          return text;
        }
      }
      const { lead, core, trail } = splitToken(text);
      if (!core || URL_OR_HANDLE.test(core)) return text;
      const key = toLower(core, locale);

      // English first-person "i" / "i'm" / "i've" / "i'll" / "i'd" is always capitalized.
      if (baseLang === 'en' && core[0] === 'i' && EN_FIRST_PERSON.has(key)) {
        return lead + capitalizeFirstLetter(core, locale) + trail;
      }

      // Repair lowercase sentence starts (skip camelCase brands like "iPhone").
      if (startsSentence) {
        const fc = core.charCodeAt(0);
        if (isAsciiLower(fc)) {
          if (core.length >= 2 && isAsciiUpper(core.charCodeAt(1))) return text;
          return lead + capitalizeFirstLetter(core, locale) + trail;
        }
        if (fc >= 128 && /^\p{Ll}/u.test(core) && !CAMEL_CASE.test(core)) {
          return lead + capitalizeFirstLetter(core, locale) + trail;
        }
        return text;
      }

      // Auto-translated tracks often capitalize the first word of a continuation
      // cue mid-sentence. Lowercase closed-class function words unless adjacent
      // to another capitalized word (preserving titles like "The Matrix").
      if (midLower && !words[index].speakerStart && !words[index].cueStart &&
        gapMs < PAUSE_MS && (!lead || !OPENING_MARKS.test(lead)) &&
        !/[:—–-]$/u.test(prevText.replace(TRAILING_CLOSERS, '')) &&
        isTitleCaseCore(core) && midLower.has(key)) {
        const nextIdx = this._nextRealIndex(words, inTag, index + 1);
        const nextCore = nextIdx >= 0 && !shouting?.[nextIdx] ? splitToken(texts[nextIdx]).core : '';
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
