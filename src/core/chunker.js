(() => {
  'use strict';

  const loadDep = (key, path) => {
    if (globalThis.YTSC?.[key]) return globalThis.YTSC[key];
    if (typeof require !== 'undefined') return require(path)[key];
    throw new Error(`YTSC dependency missing: ${key}`);
  };

  const DEFAULTS = {
    maxWords: 6, // TikTok-style short bursts
    maxChars: 30, // ~2 lines at the overlay's max width
    pauseMs: 600, // silence that forces a new chunk
    onsetPauseMs: 750, // estimated silence from word onset when ASR stretches endMs
    softPauseMs: 300, // internal pause preferred when cutting an unpunctuated full chunk
    softTailPauseMs: 400, // pause after 1-2 words past a full unpunctuated chunk that marks a clause end
    holdMs: 500, // keep a chunk visible briefly after its last word
    minCommaWords: 3, // break after a comma once the chunk has this many words
    strandWords: 3, // a sentence end this close to a full chunk is not left on its own
    lineChars: 32, // wrap a manual caption line once it is longer than this
    speakerMarkers: true, // render ">> " before speaker turns; false in clean verbatim
  };
  // Per caption style (the `style` option). Boring, for accessibility, fills one
  // line of its 42ch panel, so captions change less often.
  const STYLE_OPTIONS = {
    boring: { maxWords: 7, maxChars: 42, minCommaWords: 5 },
  };
  // Live chunks show only once complete, so every extra word shows them later.
  const LIVE_MAX_WORDS = { default: 5, boring: 6 };
  // Longest "[…]" sound tag a live chunk keeps whole (as disfluency.js recognises it).
  const MAX_TAG_WORDS = 6;
  const KANA_START = /^\p{Script=Hiragana}/u;

  // Words that strongly pull forward into the next word; on unpunctuated tracks,
  // stepping back 1-2 words avoids stranding them at the end of a chunk.
  const DANGLING_END = new Set([
    // English articles, determiners, prepositions, conjunctions, auxiliaries & contractions
    'a', 'an', 'the', 'this', 'that', 'these', 'those', 'my', 'your', 'his', 'her', 'its', 'our', 'their',
    'of', 'to', 'for', 'with', 'from', 'into', 'onto', 'between', 'during', 'without', 'at', 'by', 'as', 'than',
    'and', 'but', 'or', 'nor', 'so', 'if', 'when', 'while', 'because', 'although', 'though', 'unless', 'until', 'since', 'whether',
    'i', 'he', 'she', 'we', 'they', 'what', 'who', 'which', 'where',
    'is', 'am', 'are', 'was', 'were', 'have', 'has', 'had', 'will', 'would', 'could', 'should', 'can', 'very',
    "i'm", "i've", "i'll", "i'd", "you're", "you've", "you'll", "you'd",
    "he's", "he'll", "he'd", "she's", "she'll", "she'd", "we're", "we've", "we'll", "we'd",
    "they're", "they've", "they'll", "they'd", "it's", "that's", "there's", "here's",
    "don't", "doesn't", "didn't", "can't", "won't", "wouldn't", "couldn't", "shouldn't",
    "isn't", "aren't", "wasn't", "weren't", "haven't", "hasn't", "hadn't",
    // German
    'der', 'die', 'das', 'den', 'dem', 'des', 'ein', 'eine', 'einen', 'einem', 'einer',
    'und', 'aber', 'oder', 'mit', 'von', 'zu', 'für', 'dass', 'weil', 'wenn', 'als',
    // Vietnamese
    'và', 'nhưng', 'hoặc', 'của', 'là', 'trong', 'cho', 'với', 'một', 'những', 'các',
    'đã', 'đang', 'sẽ', 'không', 'rất', 'vì', 'nếu', 'khi', 'để',
  ]);

  // Subset of DANGLING_END that also regularly close an English clause before a
  // pause ("it really isn't", "any of this"), so they are not pulled across silence.
  const PAUSE_CLOSERS = new Set([
    "don't", "doesn't", "didn't", "can't", "won't", "wouldn't", "couldn't", "shouldn't",
    "isn't", "aren't", "wasn't", "weren't", "haven't", "hasn't", "hadn't",
    'this', 'that', 'these', 'those',
  ]);

  // Clause-opening coordinators that start a new clause rather than finishing the previous one.
  const CLAUSE_STARTERS = new Set(['and', 'but', 'or', 'nor', 'so', 'if', 'when', 'while', 'because', 'although', 'though']);

  // English first-person contractions are always Title-Case even mid-sentence.
  const EN_FIRST_PERSON = new Set(['i', "i'm", "i've", "i'll", "i'd", 'i’m', 'i’ve', 'i’ll', 'i’d']);
  const SPECIAL_CASE_LANGS = new Set(['tr', 'az', 'lt', 'el']);

  const isAsciiUpper = (c) => c >= 65 && c <= 90;
  const isAsciiLower = (c) => c >= 97 && c <= 122;
  const isAsciiAlnum = (c) => isAsciiLower(c) || isAsciiUpper(c) || (c >= 48 && c <= 57);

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

  function isSoundTag(text) {
    if (!text) return false;
    const s = typeof text === 'string' ? text : String(text);
    const c0 = s.charCodeAt(0);
    if (c0 !== 91 && c0 > 32) return false;
    const trimmed = s.trim();
    return trimmed.length >= 2 && trimmed.charCodeAt(0) === 91 && trimmed.charCodeAt(trimmed.length - 1) === 93;
  }

  function wordCore(text) {
    if (!text) return '';
    const s = typeof text === 'string' ? text : String(text);
    const len = s.length;
    let start = 0;
    let end = len;
    while (start < end) {
      const c = s.charCodeAt(start);
      if (c >= 128) return s.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
      if (isAsciiAlnum(c)) break;
      start++;
    }
    while (end > start) {
      const c = s.charCodeAt(end - 1);
      if (c >= 128) return s.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
      if (isAsciiAlnum(c)) break;
      end--;
    }
    if (start >= end) return '';
    return start === 0 && end === len ? s : s.slice(start, end);
  }

  function lettersOf(text) {
    return String(text || '').replace(/[^\p{L}]/gu, '');
  }

  /**
   * Single-pass ASCII casing check for `core`, falling back to Unicode regexes on non-ASCII.
   * Returns { letterCount, title, allLower, firstUpper }.
   */
  function analyzeCore(core) {
    let letterCount = 0;
    let firstUpper = false;
    let upperCount = 0;
    let lowerCount = 0;
    for (let i = 0; i < core.length; i++) {
      const c = core.charCodeAt(i);
      if (c >= 128) {
        const letters = [...lettersOf(core)];
        const count = letters.length;
        const firstIsUp = count > 0 && /\p{Lu}/u.test(letters[0]);
        const title = count >= 2 && firstIsUp && letters.slice(1).every((ch) => /\p{Ll}/u.test(ch));
        const allLower = count > 0 && !letters.some((ch) => /\p{Lu}/u.test(ch));
        return { letterCount: count, title, allLower, firstUpper: firstIsUp };
      }
      if (isAsciiUpper(c)) {
        if (letterCount === 0) firstUpper = true;
        upperCount++;
        letterCount++;
      } else if (isAsciiLower(c)) {
        lowerCount++;
        letterCount++;
      }
    }
    return {
      letterCount,
      title: letterCount >= 2 && firstUpper && upperCount === 1 && lowerCount === letterCount - 1,
      allLower: letterCount > 0 && upperCount === 0,
      firstUpper,
    };
  }

  /**
   * On unpunctuated non-German ASR tracks, YouTube omits periods but still
   * emits sentence-initial capitals. Find solo Title-Case words that appear
   * mostly lowercase elsewhere in the same track (excluding proper nouns,
   * multi-word titles, acronyms and English first-person contractions).
   */
  function likelySentenceStarts(words, language = '') {
    const baseLang = String(language || '').trim().toLowerCase().split(/[-_]/)[0];
    if (baseLang === 'de') return null;
    const locale = resolveLocale(language, baseLang);
    const nWords = words.length;
    const counts = new Map();
    // bit 1 = isTitle, bit 2 = startsUpper (non-first-person)
    const flags = new Uint8Array(nWords);
    const keys = new Array(nWords);

    for (let i = 0; i < nWords; i++) {
      const word = words[i];
      if (word.standalone || isSoundTag(word.text)) continue;
      const core = wordCore(word.text);
      if (!core) continue;
      const info = analyzeCore(core);
      if (!info.letterCount) continue;
      const key = toLower(core, locale);
      keys[i] = key;
      let f = 0;
      if (info.firstUpper && !EN_FIRST_PERSON.has(key)) f |= 2;
      if (info.letterCount >= 2) {
        let entry = counts.get(key);
        if (!entry) {
          entry = { lower: 0, title: 0 };
          counts.set(key, entry);
        }
        if (info.title) {
          entry.title++;
          f |= 1;
        } else if (info.allLower) {
          entry.lower++;
        }
      }
      flags[i] = f;
    }

    const starts = new Set();
    for (let i = 1; i < nWords; i++) {
      if ((flags[i] & 1) === 0) continue;
      const key = keys[i];
      if (EN_FIRST_PERSON.has(key)) continue;
      if ((flags[i - 1] & 2) !== 0 || (i + 1 < nWords && (flags[i + 1] & 2) !== 0)) continue;
      const entry = counts.get(key);
      if (entry && entry.lower > entry.title) starts.add(words[i]);
    }
    return starts.size ? starts : null;
  }

  /** Approximate spoken duration of a word in ms, for detecting pauses hidden by stretched ASR endMs. */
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
      if (isAsciiAlnum(c)) len++;
    }
    return Math.min(550, Math.max(200, 100 + len * 50));
  }

  /**
   * Where to cut a word stream into chunks. Shared by batch and live chunking.
   * Single responsibility: break decisions only.
   */
  class ChunkRules {
    constructor(options = {}, textUtils = null) {
      this.opts = { ...DEFAULTS, ...STYLE_OPTIONS[options.style], ...options };
      this.text = textUtils || loadDep('TextUtils', './text-utils.js');
      this._markerWidth = this.opts.speakerMarkers === false ? 0 : 3;
    }

    breakBefore(current, next) {
      return this.mustBreak(current, next) || this.isFull(current, next);
    }

    /** A break the words ask for: a new caption line, a standalone cue or a pause. */
    mustBreak(current, next) {
      return this.hardBreak(current, next) || this.hasOnsetPause(current, next);
    }

    /** Explicit structural or silence break (speaker/cue/standalone/real gap). */
    hardBreak(current, next) {
      if (!current.length) return false;
      const last = current[current.length - 1];
      // Standalone words (e.g. the ♪ music cue) always get a chunk of their own.
      // A manual caption cue starts its own chunk. Only preserved lines bypass
      // the normal break rules; estimated timing alone says nothing about size.
      if (next.speakerStart || next.cueStart || next.standalone || last.standalone) return true;
      if (next.preserveLine && last.preserveLine) return false;
      return next.startMs - last.endMs >= this.opts.pauseMs;
    }

    /** True when timed word onsets indicate a speech pause hidden by stretched ASR endMs. */
    hasOnsetPause(current, next) {
      if (!current.length) return false;
      const last = current[current.length - 1];
      if (next.preserveLine && last.preserveLine) return false;
      return this.onsetPauseMs(last, next) >= this.opts.onsetPauseMs;
    }

    /**
     * Estimated silence between two timed ASR words whose `endMs` was stretched
     * to the next onset (or capped at +1200ms). 0 for estimated/live zero-length
     * words and for auto-translated tracks whose per-word timings are synthetic.
     */
    onsetPauseMs(last, next) {
      if (this.opts.onsetPauses === false) return 0;
      if (!last || !next || last.estimated || next.estimated) return 0;
      if (!Number.isFinite(last.startMs) || !Number.isFinite(next.startMs)) return 0;
      if (last.endMs <= last.startMs) return 0;
      return Math.max(0, next.startMs - last.startMs - estimatedSpokenMs(last.text));
    }

    /** True when `word` is a bound prefix ("Dr.", "Mr.", "J. K.", "No. 1") that stays with `next`. */
    isBoundPrefix(word, next, prev = null) {
      if (!word || !next) return false;
      return this.text.isBoundPrefix(word.text, next.text, prev?.text);
    }

    /** True when leaving `word` at the end of an unpunctuated chunk cuts mid-phrase. */
    isDanglingEnd(word, next, prev = null) {
      if (!word || this.text.pauseAfter(word.text, next?.text, prev?.text)) return false;
      if (this.isBoundPrefix(word, next, prev)) return true;
      const key = this.text.comparableWord(word.text);
      if (DANGLING_END.has(key)) return true;
      // Keep capitalized possessive pairs together ("Valentine's Day").
      if (!next) return false;
      const t = word.text;
      if (t.length < 3 || t.charCodeAt(t.length - 1) !== 115) return false;
      const pen = t.charCodeAt(t.length - 2);
      if (pen !== 39 && pen !== 8217) return false;
      return /\p{Lu}.*['’]s$/u.test(t) && /^\p{Lu}/u.test(next.text);
    }

    /** Speech pause between two adjacent words (real gap or onset-estimated silence). */
    _pairPause(last, next) {
      if (!last || !next) return 0;
      return Math.max(next.startMs - last.endMs, this.onsetPauseMs(last, next));
    }

    /** True when `word` strongly pulls forward even across a speech pause. */
    _isStrongDanglingEnd(word, next, prev = null) {
      if (!this.isDanglingEnd(word, next, prev)) return false;
      if (this.isBoundPrefix(word, next, prev)) return true;
      return !PAUSE_CLOSERS.has(this.text.comparableWord(word.text));
    }

    /**
     * Steps back past a trailing bound prefix ("Dr.", "Mr.", "J. K.", "No. 1")
     * so it stays with `next` in the following chunk when that fits.
     */
    boundPrefixCut(current, next) {
      if (current.length < 2) return 0;
      let cut = current.length;
      const minCut = Math.max(1, current.length - 3);
      const nextLen = this._addedLength(next);
      while (cut > minCut) {
        const trailing = current[cut - 1];
        const following = current[cut] || next;
        const before = cut >= 2 ? current[cut - 2] : null;
        if (!this.isBoundPrefix(trailing, following, before)) break;
        const nextCut = cut - 1;
        if (this._sliceLength(current, nextCut, current.length) + nextLen > this.opts.maxChars) break;
        cut = nextCut;
      }
      return cut < current.length ? cut : 0;
    }

    /**
     * Preferred cut index inside a full unpunctuated chunk: first at the strongest
     * internal speech pause, then before a likely sentence-start capital, otherwise
     * stepping back past 1-2 dangling starters. Returns 0 when keeping the full chunk is best.
     */
    unpunctuatedCut(current, next, sentenceStarts = null) {
      if (current.length < 3) return 0;
      const last = current[current.length - 1];
      const beforeLast = current[current.length - 2];
      const nextLen = this._addedLength(next);
      const boundaryPause = this._pairPause(last, next);
      const cleanBoundaryPause = boundaryPause >= this.opts.softPauseMs && !this._isStrongDanglingEnd(last, next, beforeLast);
      // 1. Cut at the strongest internal speech pause when the moved tail fits with `next`.
      //    If there is already a clean pause right before `next`, only cut earlier for a stronger one.
      let bestPause = cleanBoundaryPause ? boundaryPause + 1 : this.opts.softPauseMs;
      let pauseCut = 0;
      for (let cut = 2; cut < current.length; cut++) {
        if (this.isBoundPrefix(current[cut - 1], current[cut], current[cut - 2])) continue;
        const pause = this._pairPause(current[cut - 1], current[cut]);
        if (pause >= bestPause && this._sliceLength(current, cut, current.length) + nextLen <= this.opts.maxChars) {
          bestPause = pause;
          pauseCut = cut;
        }
      }
      if (pauseCut) return pauseCut;

      // 2. Cut before a likely sentence-start capital unless the preceding word
      //    would be left dangling mid-phrase.
      if (sentenceStarts) {
        for (let cut = 2; cut < current.length; cut++) {
          if (!sentenceStarts.has(current[cut])) continue;
          const prev = current[cut - 1];
          if (this._blocksSentenceCut(prev, current[cut], current[cut - 2])) continue;
          if (this._sliceLength(current, cut, current.length) + nextLen <= this.opts.maxChars) return cut;
        }
        // When `next` itself starts a new sentence, keep the boundary right before it
        // instead of pulling a trailing word (e.g. Vietnamese question-final "không") across.
        if (sentenceStarts.has(next) && !this._blocksSentenceCut(last, next, beforeLast)) return 0;
      }

      // Keep a clean soft-pause boundary instead of pulling a trailing word across it.
      if (cleanBoundaryPause) return 0;

      // 3. Step back past up to 2 dangling words (e.g. "what a", "of my", "I'm the").
      return this.danglingCut(current, next);
    }

    /**
     * Where to cut a full unspaced chunk so the next one doesn't open with a Japanese
     * particle or ending ("編集|だった", not "編集だ|った"). 0 when the full chunk is best.
     */
    phraseCut(current, next) {
      const opensPhrase = (word, prev) => !word.glue || !KANA_START.test(word.text) || this.text.pauseAfter(prev.text);
      const last = current.length - 1;
      if (last < 2 || opensPhrase(next, current[last])) return 0;
      for (let cut = last; cut * 2 >= current.length; cut--) {
        if (!opensPhrase(current[cut], current[cut - 1])) continue;
        return this._sliceLength(current, cut, current.length) + this._addedLength(next) <= this.opts.maxChars ? cut : 0;
      }
      return 0;
    }

    _blocksSentenceCut(prev, next, beforePrev = null) {
      // Vietnamese "không" also closes yes/no questions ("đúng không", "phải không").
      return this.isDanglingEnd(prev, next, beforePrev) && wordCore(prev?.text).toLowerCase() !== 'không';
    }

    /** Steps back past up to 2 trailing dangling words when the moved words fit with `next`. */
    danglingCut(current, next, { acrossPause = false } = {}) {
      if (current.length < 3) return 0;
      let cut = current.length;
      const minCut = Math.max(2, current.length - 2);
      const nextLen = this._addedLength(next);
      while (cut > minCut) {
        const trailing = current[cut - 1];
        const following = current[cut] || next;
        const before = cut >= 2 ? current[cut - 2] : null;
        const dangling = acrossPause
          ? this._isStrongDanglingEnd(trailing, following, before)
          : this.isDanglingEnd(trailing, following, before);
        if (!dangling) break;
        const nextCut = cut - 1;
        if (this._sliceLength(current, nextCut, current.length) + nextLen > this.opts.maxChars) break;
        cut = nextCut;
      }
      return cut < current.length ? cut : 0;
    }

    /** No room for the next word. */
    isFull(current, next) {
      const len = current.length;
      if (!len) return false;
      if (next.preserveLine && current[len - 1].preserveLine) return false;
      if (this._wordCount(current) >= this.opts.maxWords) return true;
      const nextLen = this._addedLength(next);
      return this._sliceLength(current, 0, len) + nextLen > this.opts.maxChars;
    }

    fits(words) {
      return this._length(words) <= this.opts.maxChars;
    }

    breakAfter(current, next = null) {
      const last = current[current.length - 1];
      if (!last || last.preserveLine) return false;
      const prev = current.length >= 2 ? current[current.length - 2] : null;
      if (this.text.sentenceIsComplete(last.text, next?.text, prev?.text)) return true;
      return this._wordCount(current) >= this.opts.minCommaWords && this._endsClause(last);
    }

    _mustBreakPair(last, next) {
      if (next.speakerStart || next.cueStart || next.standalone || last.standalone) return true;
      if (next.preserveLine && last.preserveLine) return false;
      return next.startMs - last.endMs >= this.opts.pauseMs ||
        this.onsetPauseMs(last, next) >= this.opts.onsetPauseMs;
    }

    /**
     * How many words from words[i] on finish their sentence or clause, when that
     * is at most strandWords; 0 when more follow. Cutting before them would
     * leave them stranded in a chunk of their own.
     */
    strandedTail(words, i, { unpunctuated = false } = {}) {
      for (let n = 1; n <= this.opts.strandWords; n++) {
        const idx = i + n - 1;
        const word = words[idx];
        if (!word || (n > 1 && this._mustBreakPair(words[idx - 1], word))) return n - 1;
        const prev = idx > 0 ? words[idx - 1] : null;
        if (this.text.sentenceIsComplete(word.text, words[idx + 1]?.text, prev?.text) || this._endsClause(word)) return n;
      }
      if (!unpunctuated || this.opts.strandWords < 1) return 0;
      // On unpunctuated tracks, conversational sentence ends often pause 400-740 ms
      // (below onsetPauseMs). Recognize 1-2 finishing words before such a pause so
      // the final word ("anytime", "bored", "off", "of this") is not left out,
      // unless there is already a clean boundary right before words[i] that is at
      // least as strong.
      const prev = i > 0 ? words[i - 1] : null;
      const prev2 = i > 1 ? words[i - 2] : null;
      const beforePause = prev ? this._pairPause(prev, words[i]) : 0;
      const minTailPause = prev && beforePause >= this.opts.softPauseMs && !this._isStrongDanglingEnd(prev, words[i], prev2)
        ? Math.max(this.opts.softTailPauseMs, beforePause + 1)
        : this.opts.softTailPauseMs;
      const limit = Math.min(2, this.opts.strandWords);
      for (let n = 1; n <= limit; n++) {
        const cur = words[i + n - 1];
        const nxt = words[i + n];
        if (!cur || !nxt) return 0;
        if (n > 1) {
          if (this._pairPause(words[i + n - 2], cur) >= this.opts.softPauseMs) return 0;
          if (CLAUSE_STARTERS.has(this.text.comparableWord(words[i].text))) return 0;
        }
        const beforeCur = i + n - 2 >= 0 ? words[i + n - 2] : null;
        if (this._pairPause(cur, nxt) >= minTailPause && !this._isStrongDanglingEnd(cur, nxt, beforeCur)) {
          return n;
        }
      }
      return 0;
    }

    /**
     * Where to cut a full chunk early so `tail` joins its last words: after its
     * last comma, or else where the two chunks come out about even. 0 when the
     * tail fits with neither.
     */
    earlyCut(current, tail, { unpunctuated = false } = {}) {
      const tailLen = this._length(tail) + (tail[0].glue ? 0 : 1);
      for (let i = current.length - 2; i >= 1; i--) {
        if (this._endsClause(current[i])) {
          if (this._sliceLength(current, i + 1, current.length) + tailLen <= this.opts.maxChars) return i + 1;
          break;
        }
      }
      let best = 0;
      let bestScore = Infinity;
      for (let cut = 2; cut < current.length; cut++) {
        const restLen = this._sliceLength(current, cut, current.length) + tailLen;
        if (restLen <= this.opts.maxChars) {
          const gap = Math.abs(this._sliceLength(current, 0, cut) - restLen);
          const bound = this.isBoundPrefix(current[cut - 1], current[cut], current[cut - 2]);
          const dangling = bound || (unpunctuated && this.isDanglingEnd(current[cut - 1], current[cut], current[cut - 2]));
          const score = gap + (bound ? 100 : dangling ? 8 : 0);
          if (score < bestScore || (score === bestScore && !dangling)) {
            best = cut;
            bestScore = score;
          }
        }
      }
      // If the best >=2 cut still splits a bound prefix ("Dr. | Oz"), try cut = 1.
      if ((!best || this.isBoundPrefix(current[best - 1], current[best], current[best - 2])) &&
          current.length >= 2 &&
          !this.isBoundPrefix(current[0], current[1]) &&
          this._sliceLength(current, 1, current.length) + tailLen <= this.opts.maxChars) {
        return 1;
      }
      return best;
    }

    /** Columns on screen, spaces included. */
    _sliceLength(words, start, end) {
      if (start >= end) return -1;
      let n = words[start].glue ? 0 : -1;
      for (let i = start; i < end; i++) n += this._addedLength(words[i]);
      return n;
    }

    /** Columns a word adds after another one, with the space between them. */
    _addedLength(word) {
      return this.text.columns(word.text) + (word.speakerStart ? this._markerWidth : 0) + (word.glue ? 0 : 1);
    }

    /**
     * Words as a reader counts them. The pieces of an unspaced script are finer
     * than words ("し", "て", "い", "た"), so two of them count as one.
     */
    _wordCount(words) {
      let n = words.length;
      for (let i = 1; i < words.length; i++) if (words[i].glue) n -= 0.5;
      return n;
    }

    _length(words) {
      return this._sliceLength(words, 0, words.length);
    }

    _endsClause(word) {
      return this.text.pauseAfter(word.text) === 'clause';
    }

    toChunk(words) {
      const balanced = this._balanceManual(words);
      return {
        startMs: balanced[0].startMs,
        endMs: balanced[balanced.length - 1].endMs,
        text: this.text.captionText(balanced, { speakerMarkers: this._markerWidth > 0 }),
        words: balanced,
      };
    }

    /**
     * A manual line has no authored wrap and no word times. Break it into even
     * visual lines (a `lineBreak` on the first word of each extra line) so the
     * overlay can show it the way a subtitle is read, top line then bottom line.
     */
    _balanceManual(words) {
      if (words.length < 2 || words.some((w) => !w.preserveLine || w.lineBreak)) return words;
      const ends = [];
      let used = 0;
      const mw = this._markerWidth;
      words.forEach((word, i) => {
        used += word.text.length + (word.speakerStart ? mw : 0) + (i && !word.glue ? 1 : 0);
        ends.push(used);
      });
      const total = ends[ends.length - 1];
      const lineCount = Math.ceil(total / this.opts.lineChars);
      if (lineCount < 2) return words;
      const maxDist = (total / lineCount) * 0.5;
      const breaks = new Set();
      for (let line = 1; line < lineCount; line++) {
        const goal = (total * line) / lineCount;
        let best = -1;
        let bestDist = Infinity;
        for (let i = 1; i < words.length; i++) {
          if (breaks.has(i)) continue;
          // Skip lopsided splits (e.g. an unspaced CJK line followed by a trailing emoji)
          // where CSS `text-wrap: balance` wraps far better than stranding an orphan.
          const rawDist = Math.abs(ends[i - 1] - goal);
          if (rawDist > maxDist) continue;
          // Don't split an echo pair ("lang thang") or bound prefix ("Dr. Oz") just because it sits on the midpoint.
          // Nor start a line with a Japanese particle or ending ("は", "ました").
          const dist = rawDist + this._echoPenalty(words[i - 1].text, words[i].text) +
            (this.isBoundPrefix(words[i - 1], words[i], words[i - 2]) ? 12 : 0) +
            (words[i].glue && KANA_START.test(words[i].text) && !this.text.pauseAfter(words[i - 1].text) ? 4 : 0);
          if (dist < bestDist) {
            bestDist = dist;
            best = i;
          }
        }
        if (best > 0) breaks.add(best);
      }
      if (!breaks.size) return words;
      return words.map((word, i) => (breaks.has(i) ? { ...word, lineBreak: true } : word));
    }

    /** Extra cost for a break between words that rhyme, like Vietnamese "lang thang". */
    _echoPenalty(prev, next) {
      const a = String(prev || '').toLocaleLowerCase();
      const b = String(next || '').toLocaleLowerCase();
      if (a.length < 3 || b.length < 3) return 0;
      return a.slice(-3) === b.slice(-3) ? 8 : 0;
    }
  }

  /**
   * Timed words -> short timed chunks (whole timeline known up front).
   */
  class CaptionChunker {
    constructor(options = {}) {
      this.options = options;
      this.setStyle(options.style);
    }

    /** Chunk for this caption style from now on (the next build). */
    setStyle(style) {
      this.rules = new ChunkRules({ ...this.options, style });
    }

    build(words, { language = '', translated = false, speakerMarkers = true } = {}) {
      const wantMarkers = speakerMarkers && this.rules.opts.speakerMarkers !== false;
      const disableOnset = translated && this.rules.opts.onsetPauses !== false;
      const changeMarkers = wantMarkers !== (this.rules.opts.speakerMarkers !== false);
      const r = disableOnset || changeMarkers
        ? new ChunkRules({
          ...this.rules.opts,
          ...(disableOnset ? { onsetPauses: false } : null),
          speakerMarkers: wantMarkers,
        }, this.rules.text)
        : this.rules;
      words = r.text.groupSoundTags(r.text.withSpeakerBoundaries(words));
      const nWords = words.length;
      let punctuated = 0;
      for (let i = 0; i < nWords; i++) {
        if (!words[i].standalone && r.text.pauseAfter(words[i].text, words[i + 1]?.text, i > 0 ? words[i - 1].text : '')) punctuated++;
      }
      const unpunctuated = nWords >= 8 && punctuated * 50 < nWords;
      const sentenceStarts = unpunctuated ? likelySentenceStarts(words, language || this.options.language) : null;
      const chunks = [];
      let current = [];
      let pulledIn = 0; // words of a stranded tail still to take past the size cap
      const close = (count = current.length) => {
        if (count === current.length) {
          chunks.push(r.toChunk(current));
          current = [];
        } else {
          chunks.push(r.toChunk(current.slice(0, count)));
          current = current.slice(count);
        }
      };
      for (let i = 0; i < nWords; i++) {
        const word = words[i];
        if (pulledIn) pulledIn--;
        else if (r.hardBreak(current, word)) close();
        else if (r.hasOnsetPause(current, word)) {
          const cut = (unpunctuated && r.danglingCut(current, word, { acrossPause: true })) || r.boundPrefixCut(current, word);
          if (cut) close(cut);
          else if (!r.isBoundPrefix(current[current.length - 1], word, current[current.length - 2]) || r.isFull(current, word)) close();
        } else if (r.isFull(current, word)) {
          // The whole timeline is known, so look ahead: a sentence or clause that
          // ends a few words later goes into this chunk if it fits, or else the
          // chunk is cut early so those words don't end up on their own.
          const tailLen = r.strandedTail(words, i, { unpunctuated });
          if (tailLen) {
            const tail = words.slice(i, i + tailLen);
            if (r._length(current) + (tail[0].glue ? 0 : 1) + r._length(tail) <= r.opts.maxChars) pulledIn = tailLen - 1;
            else close(r.earlyCut(current, tail, { unpunctuated }) || r.boundPrefixCut(current, word) || current.length);
          } else {
            close(
              (unpunctuated && r.unpunctuatedCut(current, word, sentenceStarts)) ||
              r.boundPrefixCut(current, word) ||
              r.phraseCut(current, word) ||
              current.length
            );
          }
        }
        current.push(word);
        if (r.breakAfter(current, words[i + 1])) close();
      }
      if (current.length) close();

      const { holdMs } = r.opts;
      const nChunks = chunks.length;
      let hasSpeakers = false;
      for (let i = 0; i < nChunks; i++) {
        if (chunks[i].words[0]?.speakerStart) { hasSpeakers = true; break; }
      }
      let speakerTurn = 0;
      for (let index = 0; index < nChunks; index++) {
        const chunk = chunks[index];
        const nextStart = index + 1 < nChunks ? chunks[index + 1].startMs : Infinity;
        const endMs = Math.min(chunk.endMs + holdMs, nextStart);
        chunk.endMs = Math.max(endMs, chunk.startMs + 1);
        chunk.index = index;
        if (hasSpeakers) {
          if (index > 0 && chunk.words[0]?.speakerStart) speakerTurn++;
          chunk.speakerTurn = speakerTurn;
        }
      }
      return chunks;
    }
  }

  /**
   * Incremental chunking for words arriving in real time (live DOM mode).
   * Only complete chunks are emitted, so nothing grows word by word on screen.
   */
  class LiveChunker {
    constructor(options = {}) {
      this.options = options;
      this.style = options.style;
      this.speakerMarkers = options.speakerMarkers !== false;
      this._rebuildRules();
      this.pending = [];
      this.count = 0;
      this.openTag = 0; // words into a "[…]" tag that has not closed yet
      this.speakerStart = false;
      this.speakerTurn = -1;
    }

    /** Chunk for this caption style from now on; words already pending stay. */
    setStyle(style) {
      this.style = style;
      this._rebuildRules();
    }

    /** Toggle ">> " counting/rendering from now on; words already pending stay. */
    setSpeakerMarkers(speakerMarkers) {
      this.speakerMarkers = speakerMarkers !== false;
      this._rebuildRules();
    }

    _rebuildRules() {
      const maxWords = LIVE_MAX_WORDS[this.style] ?? LIVE_MAX_WORDS.default;
      this.rules = new ChunkRules({
        maxWords,
        ...this.options,
        style: this.style,
        speakerMarkers: this.speakerMarkers,
      });
    }

    /** Returns the chunks completed by these words (possibly none). */
    push(texts, nowMs) {
      const r = this.rules;
      const closed = [];
      for (let i = 0; i < texts.length; i++) {
        const text = texts[i];
        if (text === '>>') {
          if (this.pending.length) closed.push(this._close());
          this.speakerStart = true;
          continue;
        }
        const word = { text, startMs: nowMs, endMs: nowMs };
        if (this.speakerStart) {
          word.speakerStart = true;
          this.speakerStart = false;
        }
        // A "[…]" sound tag stays in one chunk, so clean verbatim can recognise it.
        if (!this.openTag && this.pending.length) {
          if (r.mustBreak(this.pending, word) || r.breakAfter(this.pending, word)) {
            closed.push(this._close());
          } else if (r.isFull(this.pending, word)) {
            closed.push(this._close(r.boundPrefixCut(this.pending, word) || this.pending.length));
          }
        }
        this.pending.push(word);
        this._followTag(text);
        if (!this.openTag) {
          const nextText = i + 1 < texts.length && texts[i + 1] !== '>>' ? texts[i + 1] : '';
          if (nextText) {
            if (r.breakAfter(this.pending, { text: nextText })) closed.push(this._close());
          } else {
            const prevText = this.pending.length >= 2 ? this.pending[this.pending.length - 2].text : '';
            if (!r.text.isAmbiguousPeriod(text, prevText) && r.breakAfter(this.pending)) {
              closed.push(this._close());
            }
          }
        }
      }
      return closed;
    }

    /** Tracks whether the words so far are inside a "[…]" tag (at most MAX_TAG_WORDS). */
    _followTag(text) {
      if (this.openTag) this.openTag = text.includes(']') || this.openTag >= MAX_TAG_WORDS ? 0 : this.openTag + 1;
      else if (text.startsWith('[') && !text.includes(']')) this.openTag = 1;
    }

    /** Closes whatever is pending (called after a pause). */
    flush() {
      return this.pending.length ? this._close() : null;
    }

    _close(count = this.pending.length) {
      const words = count < this.pending.length ? this.pending.slice(0, count) : this.pending;
      if (words[0]?.speakerStart) {
        this.speakerTurn = this.speakerTurn < 0 ? (this.count ? 1 : 0) : this.speakerTurn + 1;
      }
      const chunk = { ...this.rules.toChunk(words), index: this.count++ };
      if (this.speakerTurn >= 0) chunk.speakerTurn = this.speakerTurn;
      this.pending = count < this.pending.length ? this.pending.slice(count) : [];
      if (!this.pending.length) this.openTag = 0;
      return chunk;
    }
  }

  const api = { ChunkRules, CaptionChunker, LiveChunker };
  globalThis.YTSC = Object.assign(globalThis.YTSC || {}, api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
