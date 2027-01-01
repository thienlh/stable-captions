(() => {
  'use strict';

  // Punctuation that hangs off the word before it ("hello ," -> "hello,") or
  // leads into the word after it ("¿ qué" -> "¿qué"). Bare straight quotes are
  // ambiguous (opening or closing), so they stay put.
  const CLOSING = /^[.,;:!?…%)\]}»”’"'、。，！？；：）」』،؛؟]+$/u;
  // Marks a speaker pauses after, in the scripts caption tracks use (Latin,
  // full-width CJK, Arabic), allowing closing quotes or brackets after them.
  const SENTENCE_PAUSE = /[.!?…。！？؟]["'»”’)}\]）」』]*$/u;
  const CLAUSE_PAUSE = /[,;:、，；：،؛]["'»”’)}\]）」』]*$/u;
  const OPENING = /^[(\[{«“‘¿¡（「『]+$/u;
  const OPENING_PREFIX = /^["'“‘«(（「『¿¡]+/u;
  const TRAILING_CLOSER = /["'»”’)\]}）」』]+$/u;
  const QUOTES = /^["']+$/u;
  const EDGE_NON_ALNUM = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
  const ZERO_WIDTH = /[\u200b\ufeff]/;
  const ZERO_WIDTH_G = /[\u200b\ufeff]/g;
  const MULTI_WS = /\s{2,}|[\t\r\n\f\v\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/;
  const ANY_WS = /\s/;
  // Scripts written without spaces between words.
  const UNSPACED_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
  const HAS_ALNUM = /[\p{L}\p{N}]/u;
  // Abbreviations ending in "." that never close a sentence and bind forward to the next word.
  const PREFIX_ABBREVIATIONS = new Set([
    'dr', 'mr', 'mrs', 'mx', 'prof', 'mt',
    'sgt', 'capt', 'lt', 'cpl', 'pvt', 'cmdr', 'supt', 'msgr',
    'sra', 'srta', 'mme', 'mlle', 'dott',
    'vs', 'approx', 'dept', 'e.g', 'i.e',
  ]);
  // Titles that only bind when capitalized (avoids lowercase words like "rep.", "hon.").
  const TITLE_CASE_PREFIX_ABBREVIATIONS = new Set([
    'rev', 'gov', 'pres', 'col', 'maj', 'adm', 'rep', 'hon', 'ft', 'fr',
  ]);
  // Titles that also collide with names/streets ("St.", "Sen.", "Gen."): bind only before a capitalized non-opener.
  const CONTEXT_TITLE_ABBREVIATIONS = new Set(['st', 'sen', 'gen']);
  // Reference/month abbreviations that bind forward before a number ("No. 1", "Sept. 11").
  const NUMBER_PREFIX_ABBREVIATIONS = new Set([
    'no', 'fig', 'vol', 'ch', 'pt', 'sec', 'est', 'p', 'pp',
    'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
  ]);
  // Abbreviations that can appear mid-sentence ("U.S. economy") or close a sentence ("in the U.S. Then...").
  const GENERAL_ABBREVIATIONS = new Set([
    'jr', 'sr', 'etc', 'inc', 'ltd', 'corp', 'ph.d', 'm.d', 'b.c', 'a.d',
    'u.s', 'u.k', 'u.s.a', 'a.m', 'p.m',
  ]);
  // Explicit time-zone abbreviations that can follow "a.m." / "p.m." without ending a sentence.
  const TIMEZONES = new Set([
    'UTC', 'GMT', 'EST', 'EDT', 'CST', 'CDT', 'MST', 'MDT', 'PST', 'PDT',
    'AKST', 'AKDT', 'HST', 'AST', 'ADT', 'NST', 'NDT', 'ET', 'CT', 'MT', 'PT',
    'BST', 'CET', 'CEST', 'EET', 'EEST', 'IST', 'JST', 'KST', 'ICT', 'SGT', 'HKT',
    'AEST', 'AEDT', 'ACST', 'ACDT', 'AWST', 'NZST', 'NZDT',
  ]);
  // Common capitalized sentence openers, used to separate sentence breaks after ambiguous abbreviations/initials.
  const SENTENCE_OPENERS = new Set([
    'the', 'a', 'an', 'this', 'that', 'these', 'those', 'there', 'here',
    'i', "i'm", "i've", "i'll", "i'd", 'we', "we're", 'you', "you're", 'they', "they're",
    'he', "he's", 'she', "she's", 'it', "it's",
    'and', 'but', 'or', 'so', 'then', 'now', 'next', 'when', 'while', 'where', 'what', 'who', 'why', 'how',
    'if', 'because', 'although', 'though', 'however', 'actually', 'also', 'well', 'yes', 'no', 'okay', 'ok',
    'my', 'our', 'your', 'his', 'her', 'their', 'some', 'many', 'most', 'all', 'every', 'just', 'still',
  ]);
  // Words that introduce a letter label ("Plan B.", "Vitamin C.", "World War I.").
  const LABEL_PREFIXES = new Set([
    'plan', 'grade', 'vitamin', 'option', 'part', 'type', 'group', 'room',
    'tier', 'gen', 'model', 'class', 'level', 'phase', 'stage', 'step', 'war',
  ]);
  // Single letters commonly used on their own at the end of a sentence (grades, plans, vitamins, pronoun I, Gen X/Z).
  const STANDALONE_LETTERS = new Set(['A.', 'B.', 'C.', 'D.', 'F.', 'I.', 'X.', 'Z.']);
  const DOTTED_INITIALISM = /^(?:\p{L}\.){2,}$/u;
  const SINGLE_INITIAL = /^\p{Lu}\.$/u;
  const STARTS_UPPER = /^["'“‘«(（「『¿¡]*\p{Lu}/u;
  const STARTS_LOWER = /^["'“‘«(（「『¿¡]*\p{Ll}/u;
  const STARTS_DIGIT = /^["'“‘«(（「『¿¡]*\d/u;
  const ENDS_DIGIT = /\d["'»”’)\]}）」』]*$/u;
  const SHORT_ALL_CAPS = /^["'“‘«(（「『¿¡]*[A-Z]{2,4}["'»”’)\]}）」』.,;:!?]*$/;
  let wordSegmenter; // created on first use; null where Intl.Segmenter is missing

  const isAsciiUpper = (code) => code >= 65 && code <= 90;
  const isAsciiLower = (code) => code >= 97 && code <= 122;
  const isAsciiAlnum = (code) =>
    isAsciiLower(code) || isAsciiUpper(code) || (code >= 48 && code <= 57);

  const isAllUpperAscii = (s) => {
    if (s.length < 2) return false;
    for (let i = 0; i < s.length; i++) {
      if (!isAsciiUpper(s.charCodeAt(i))) return false;
    }
    return true;
  };

  const isTitleCaseStem = (s) => {
    if (s.length < 2) return false;
    const c0 = s.charCodeAt(0);
    if (c0 < 128) {
      if (!isAsciiUpper(c0)) return false;
      for (let i = 1; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c >= 128) return /^\p{Lu}\p{Ll}+$/u.test(s);
        if (!isAsciiLower(c)) return false;
      }
      return true;
    }
    return /^\p{Lu}\p{Ll}+$/u.test(s);
  };

  const isTimezoneToken = (text) => {
    if (!text) return false;
    const core = text.replace(EDGE_NON_ALNUM, '');
    return Boolean(core && TIMEZONES.has(core));
  };

  const stripOpening = (s) => (s && !isAsciiAlnum(s.charCodeAt(0)) ? s.replace(OPENING_PREFIX, '') : s);

  const extractDotBody = (text, allowClosers) => {
    if (!text) return '';
    const last = text.charCodeAt(text.length - 1);
    if (isAsciiAlnum(last)) return '';
    let s = last <= 32 || (last >= 128 && (last === 0xfeff || last === 0x200b || /\s$/u.test(text)))
      ? TextUtils.normalize(text)
      : text;
    if (!s) return '';
    const sp = s.lastIndexOf(' ');
    if (sp >= 0) s = s.slice(sp + 1);
    const tail = s.charCodeAt(s.length - 1);
    const body = tail === 46 ? s : (allowClosers ? s.replace(TRAILING_CLOSER, '') : '');
    if (body.length < 2 || body.charCodeAt(body.length - 1) !== 46 || body.charCodeAt(body.length - 2) === 46) return '';
    return stripOpening(body);
  };

  const isNameInitial = (trimmed, nextText, prevText) => {
    if (!nextText) return false;
    const prevKey = prevText ? TextUtils.comparableWord(prevText) : '';
    if (prevKey && LABEL_PREFIXES.has(prevKey)) return false;
    const nextTrimmed = stripOpening(nextText);
    if (SINGLE_INITIAL.test(nextTrimmed)) return true;
    const nextKey = TextUtils.comparableWord(nextText);
    if (STARTS_LOWER.test(nextText)) {
      // Allow scientific binomials ("T. rex", "E. coli") while excluding pronoun "I."
      // and standalone grades/labels followed by lowercase ASR continuations.
      if (trimmed === 'I.' || nextKey.length < 3 || SENTENCE_OPENERS.has(nextKey)) return false;
      if (STANDALONE_LETTERS.has(trimmed) && (prevKey === 'a' || prevKey === 'an')) return false;
      return true;
    }
    if (!STARTS_UPPER.test(nextText) || SENTENCE_OPENERS.has(nextKey)) return false;
    if (prevText) {
      const prevTrimmed = stripOpening(prevText);
      if (SINGLE_INITIAL.test(prevTrimmed)) return true;
      if (STARTS_UPPER.test(prevText)) return true;
    }
    return !STANDALONE_LETTERS.has(trimmed) && !SHORT_ALL_CAPS.test(nextText);
  };

  const isMsPrefix = (stem, nextText, prevText) => {
    if (stem === 'Ms') return true;
    if (prevText && ENDS_DIGIT.test(prevText)) return false;
    if (stem === 'MS') {
      return !nextText || !SENTENCE_OPENERS.has(TextUtils.comparableWord(nextText));
    }
    // Lowercase "ms." only acts as a title in all-lowercase captions ("ms. smith"), not "in ms. Then".
    return Boolean(nextText && STARTS_LOWER.test(nextText) && !SENTENCE_OPENERS.has(TextUtils.comparableWord(nextText)));
  };

  const isPrefixAbbreviation = (trimmed, nextText, prevText) => {
    const stem = trimmed.slice(0, -1);
    const lower = stem.toLowerCase();
    if (PREFIX_ABBREVIATIONS.has(lower)) return true;
    if (lower === 'ms') return isMsPrefix(stem, nextText, prevText);
    if (TITLE_CASE_PREFIX_ABBREVIATIONS.has(lower) && isTitleCaseStem(stem)) return true;
    if (CONTEXT_TITLE_ABBREVIATIONS.has(lower) && (isTitleCaseStem(stem) || isAllUpperAscii(stem))) {
      return Boolean(nextText && STARTS_UPPER.test(nextText) && !SENTENCE_OPENERS.has(TextUtils.comparableWord(nextText)));
    }
    if (NUMBER_PREFIX_ABBREVIATIONS.has(lower)) return Boolean(nextText && STARTS_DIGIT.test(nextText));
    if (SINGLE_INITIAL.test(trimmed)) return isNameInitial(trimmed, nextText, prevText);
    return false;
  };

  /**
   * Pure helpers for caption text and token boundaries. No DOM.
   */
  class TextUtils {
    static normalize(text) {
      if (!text) return '';
      let s = typeof text === 'string' ? text : String(text);
      if (ZERO_WIDTH.test(s)) s = s.replace(ZERO_WIDTH_G, '');
      s = s.trim();
      if (!s) return '';
      return MULTI_WS.test(s) ? s.replace(/\s+/g, ' ') : s;
    }

    static comparableWord(word) {
      if (!word) return '';
      const s = typeof word === 'string' ? word : String(word);
      const len = s.length;
      if (!len) return '';
      // Fast path for ASCII-bounded tokens (avoids Unicode regex in the common case).
      let start = 0;
      let end = len;
      while (start < end) {
        const c = s.charCodeAt(start);
        if (c >= 128) return s.toLowerCase().replace(EDGE_NON_ALNUM, '');
        if (isAsciiAlnum(c)) break;
        start++;
      }
      while (end > start) {
        const c = s.charCodeAt(end - 1);
        if (c >= 128) return s.toLowerCase().replace(EDGE_NON_ALNUM, '');
        if (isAsciiAlnum(c)) break;
        end--;
      }
      if (start >= end) return '';
      const slice = start === 0 && end === len ? s : s.slice(start, end);
      return slice.toLowerCase();
    }

    static splitWords(text) {
      if (!text) return [];
      // ASR glues back-to-back sound tags ("[âm nhạc][ca hát]"): two tags, not one
      // word. Only tags that open a word; "matrix[row][column]" stays as written.
      let n = TextUtils.normalize(text);
      if (!n) return [];
      if (n.indexOf('[') !== -1) {
        n = n.replace(/(?<=(?:^|\s)(?:\[[^[\]]*\])+)(?=\[)/g, ' ');
      }
      if (!ANY_WS.test(n)) return [n];
      return TextUtils.attachPunctuation(n.split(' '));
    }

    /** True for text in a script written without spaces between words (Japanese, Chinese, Thai…). */
    static isUnspaced(text) {
      return UNSPACED_SCRIPT.test(text);
    }

    /**
     * The words inside one space-delimited token of an unspaced script
     * ("今日は晴れ。" -> "今日", "は", "晴れ。"). Marks stay on their word, and a
     * "[…]" sound tag stays whole. Joining the parts gives the token back.
     */
    static splitUnspaced(token) {
      if (!UNSPACED_SCRIPT.test(token)) return [token];
      if (wordSegmenter === undefined) {
        wordSegmenter = typeof Intl !== 'undefined' && Intl.Segmenter
          ? new Intl.Segmenter(undefined, { granularity: 'word' })
          : null;
      }
      if (!wordSegmenter) return [token];
      const out = [];
      let lead = ''; // opening marks waiting for the next word
      for (const part of token.split(/(\[[^[\]]*\])/)) {
        if (!part) continue;
        const pieces = part.charCodeAt(0) === 91 ? [part] : Array.from(wordSegmenter.segment(part), (s) => s.segment);
        for (const piece of pieces) {
          if (HAS_ALNUM.test(piece)) {
            out.push(lead + piece);
            lead = '';
          } else if (lead || !out.length || TextUtils.punctuationSide(piece) === 'next') {
            lead += piece;
          } else {
            out[out.length - 1] += piece;
          }
        }
      }
      if (lead) {
        if (out.length) out[out.length - 1] += lead;
        else out.push(lead);
      }
      return out;
    }

    /** Whether two word-timed tokens with no space between them are written without one. */
    static joinsUnspaced(prev, next) {
      if (!prev || !next || /\s$/u.test(prev) || /^\s/u.test(next)) return false;
      if (prev.endsWith(']') || next.startsWith('[')) return false; // sound tags stand apart
      return UNSPACED_SCRIPT.test(prev) || UNSPACED_SCRIPT.test(next);
    }

    /** Width in Latin-letter columns: Han, kana and full-width marks take two. */
    static columns(text) {
      let n = text.length;
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        if ((c >= 0x2e80 && c < 0xac00) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xff60)) n++;
      }
      return n;
    }

    /** Store speaker markers as boundaries; display them beside the next kept word. */
    static withSpeakerBoundaries(words) {
      let hasMarker = false;
      for (let i = 0; i < words.length; i++) {
        if (words[i].text === '>>') { hasMarker = true; break; }
      }
      if (!hasMarker) return words;
      const out = [];
      let marker = null;
      for (let i = 0; i < words.length; i++) {
        const word = words[i];
        if (word.text === '>>') {
          marker = word;
          continue;
        }
        out.push(marker ? {
          ...word, speakerStart: true,
          // A marker split out of the same segment must not steal speech time.
          startMs: marker.endMs === word.startMs ? marker.startMs : word.startMs,
        } : word);
        marker = null;
      }
      return out;
    }

    static captionText(words, { speakerMarkers = true } = {}) {
      const len = words.length;
      if (!len) return '';
      let out = (speakerMarkers && words[0].speakerStart ? '>> ' : '') + words[0].text;
      for (let i = 1; i < len; i++) {
        const w = words[i];
        if (speakerMarkers && w.speakerStart) out += ` >> ${w.text}`;
        else out += w.glue ? w.text : ` ${w.text}`;
      }
      return out;
    }

    /** End of a bounded sound tag; malformed brackets remain ordinary text. */
    static soundTagEnd(words, i, span = 6) {
      if (words[i]?.text.charCodeAt(0) !== 91) return -1;
      const limit = Math.min(words.length, i + span);
      for (let j = i; j < limit; j++) {
        const word = words[j];
        if (j > i && (word.speakerStart || word.cueStart || word.text.charCodeAt(0) === 91)) return -1;
        const close = word.text.indexOf(']');
        if (close >= 0) return /^\]\p{P}*$/u.test(word.text.slice(close)) ? j : -1;
      }
      return -1;
    }

    /**
     * Keep a sound description intact when applying caption size limits.
     * `merge(first, last, text)` builds the grouped word.
     */
    static groupSoundTags(words, merge = (first, last, text) => ({ ...first, text, endMs: last.endMs })) {
      let out = null;
      for (let i = 0; i < words.length; i++) {
        const end = words[i].text.charCodeAt(0) === 91 ? TextUtils.soundTagEnd(words, i) : -1;
        if (end > i) {
          if (!out) out = words.slice(0, i);
          let joined = words[i].text;
          for (let k = i + 1; k <= end; k++) joined += (words[k].glue ? '' : ' ') + words[k].text;
          out.push(merge(words[i], words[end], joined));
          i = end;
        } else if (out) {
          out.push(words[i]);
        }
      }
      return out || words;
    }

    /** 'prev' | 'next' for a punctuation-only token, else null. */
    static punctuationSide(token) {
      if (!token) return null;
      if (isAsciiAlnum(token.charCodeAt(0))) return null;
      if (OPENING.test(token)) return 'next';
      if (CLOSING.test(token) && !QUOTES.test(token)) return 'prev';
      return null;
    }

    /**
     * Folds punctuation-only tokens into the neighbouring word, so "hello , world !"
     * reads "hello, world!" and the marks don't count as words.
     * Works on strings, or on any item given textOf/withText accessors.
     */
    static attachPunctuation(items, textOf = (x) => x, withText = (_, text) => text) {
      let hasStandalone = false;
      for (let i = 0; i < items.length; i++) {
        if (TextUtils.punctuationSide(textOf(items[i])) !== null) {
          hasStandalone = true;
          break;
        }
      }
      if (!hasStandalone) return items;
      const out = [];
      let lead = null; // opening marks waiting for the next word
      for (const item of items) {
        const text = textOf(item);
        const side = TextUtils.punctuationSide(text);
        if (side === 'next' || (side === 'prev' && lead)) {
          lead = { item: lead?.item ?? item, text: (lead?.text ?? '') + text };
        } else if (side === 'prev' && out.length) {
          const i = out.length - 1;
          out[i] = withText(out[i], textOf(out[i]) + text);
        } else {
          out.push(lead ? withText(item, lead.text + text) : item);
          lead = null;
        }
      }
      if (lead) out.push(withText(lead.item, lead.text));
      return out;
    }

    /**
     * True when `text` ends with a period whose sentence-end status depends on the
     * following word ("p.m.", "U.S.", "St.", "No.", "John F."), so streaming chunkers
     * wait for the next word (or idle flush) before deciding whether to close.
     */
    static isAmbiguousPeriod(text, prevText = '') {
      const trimmed = extractDotBody(text, true);
      if (!trimmed) return false;
      const stem = trimmed.slice(0, -1);
      const lower = stem.toLowerCase();
      if (PREFIX_ABBREVIATIONS.has(lower)) return false;
      if (TITLE_CASE_PREFIX_ABBREVIATIONS.has(lower) && isTitleCaseStem(stem)) return false;
      if (lower === 'ms') {
        if (stem === 'Ms') return false;
        return !(prevText && ENDS_DIGIT.test(prevText));
      }
      if (CONTEXT_TITLE_ABBREVIATIONS.has(lower) && (isTitleCaseStem(stem) || isAllUpperAscii(stem))) return true;
      if (NUMBER_PREFIX_ABBREVIATIONS.has(lower)) return true;
      if (GENERAL_ABBREVIATIONS.has(lower) || DOTTED_INITIALISM.test(trimmed)) return true;
      if (SINGLE_INITIAL.test(trimmed)) {
        const prevKey = prevText ? TextUtils.comparableWord(prevText) : '';
        if (prevKey && LABEL_PREFIXES.has(prevKey)) return false;
        if (STANDALONE_LETTERS.has(trimmed) &&
          (!prevText || !STARTS_UPPER.test(prevText) || prevKey === 'a' || prevKey === 'an')) {
          return false;
        }
        return true;
      }
      return false;
    }

    /**
     * True when `text` is a forward-binding prefix abbreviation or initial ("Dr.", "Mr.",
     * "J. K.", "No. 1") that should stay attached to `nextText` in the same chunk.
     */
    static isBoundPrefix(text, nextText = '', prevText = '') {
      const trimmed = extractDotBody(text, false);
      return Boolean(trimmed && isPrefixAbbreviation(trimmed, nextText, prevText));
    }

    /**
     * True when `text` ends with a non-sentence-ending abbreviation period ("Dr.", "e.g.",
     * "U.S. economy", "No. 1", "John F. Kennedy").
     */
    static isAbbreviation(text, nextText = '', prevText = '') {
      const trimmed = extractDotBody(text, true);
      if (!trimmed) return false;
      if (isPrefixAbbreviation(trimmed, nextText, prevText)) return true;
      const stem = trimmed.slice(0, -1);
      const lower = stem.toLowerCase();
      // Street address or millisecond abbreviation continuing mid-sentence ("Main St. near...", "5 ms. to run").
      if ((lower === 'st' || lower === 'ms') && nextText && STARTS_LOWER.test(nextText)) return true;
      if (GENERAL_ABBREVIATIONS.has(lower) || DOTTED_INITIALISM.test(trimmed)) {
        if (!nextText) return true;
        if (STARTS_LOWER.test(nextText)) return true;
        if (lower === 'etc' || lower === 'a.m' || lower === 'p.m') {
          return (lower === 'a.m' || lower === 'p.m') && isTimezoneToken(nextText);
        }
        return !(STARTS_UPPER.test(nextText) && SENTENCE_OPENERS.has(TextUtils.comparableWord(nextText)));
      }
      return false;
    }

    /** 'sentence' | 'clause' when a speaker pauses after this word, else null. */
    static pauseAfter(text, nextText = '', prevText = '') {
      if (!text) return null;
      if (isAsciiAlnum(text.charCodeAt(text.length - 1))) return null;
      if (SENTENCE_PAUSE.test(text)) {
        return TextUtils.isAbbreviation(text, nextText, prevText) ? null : 'sentence';
      }
      if (CLAUSE_PAUSE.test(text)) return 'clause';
      return null;
    }

    static sentenceIsComplete(text, nextText = '', prevText = '') {
      if (!text) return false;
      const last = text.charCodeAt(text.length - 1);
      if (isAsciiAlnum(last)) return false;
      // Avoid normalizing when there's no trailing whitespace or zero-width char.
      const s = (last > 32 && (last < 128 || (last !== 0xfeff && last !== 0x200b && !/\s$/u.test(text))))
        ? text
        : TextUtils.normalize(text);
      if (!SENTENCE_PAUSE.test(s)) return false;
      return !TextUtils.isAbbreviation(s, nextText, prevText);
    }

    static rawEventText(event) {
      const segs = Array.isArray(event?.segs) ? event.segs : [];
      return segs.map((s) => s.utf8 || '').join('');
    }

    static isRollupBreak(event) {
      return Boolean(event?.aAppend) && /^\s*\n\s*$/u.test(TextUtils.rawEventText(event));
    }
  }

  const api = { TextUtils };
  globalThis.YTSC = Object.assign(globalThis.YTSC || {}, api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
