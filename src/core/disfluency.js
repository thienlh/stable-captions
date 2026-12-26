(() => {
  'use strict';

  const loadDep = (key, path) => {
    if (globalThis.YTSC?.[key]) return globalThis.YTSC[key];
    if (typeof require !== 'undefined') return require(path)[key];
    throw new Error(`YTSC dependency missing: ${key}`);
  };

  // Hesitation sounds. "à" (vi) is left out: it is also a real sentence particle.
  const FILLERS = new Set([
    'um', 'umm', 'uh', 'uhh', 'uhm', 'er', 'erm', 'ah', 'hmm', 'hm', 'mm', // en
    'äh', 'ähm', 'öh', 'ehm', // de
    'ờ', 'ừm', 'ừ', 'ơ', 'ờm', // vi
  ]);
  // Sound tags YouTube's ASR inserts for music ("[Music]", "[Musik]", "[âm nhạc]").
  const MUSIC_TAGS = new Set(['music', 'musik', 'música', 'musique', 'musica', 'muziek', 'âm nhạc', 'nhạc']);
  const MUSIC_NOTE = '♪';
  // YouTube's English ASR writes these one-word sentences over music and noise.
  const ASR_MUSIC_WORDS = new Set(['heat', 'foreign']);

  // Discourse markers that are often, but not always, filler (opt-in).
  const AGGRESSIVE_PHRASES = [['you', 'know'], ['i', 'mean'], ['weißt', 'du'], ['kiểu', 'như']];
  // Coordinators do not keep a comma that only set off a dropped filler
  // ("Und, äh, am" → "Und am"). Clause commas ("glaube, dass") stay.
  const BARE_CONJ = new Set([
    'and', 'but', 'or', 'nor', 'yet', 'so',
    'und', 'oder', 'aber', 'sondern', 'doch',
    'và', 'hoặc', 'nhưng',
  ]);

  // Longest "[…]" sound tag strict cleaning looks for ("[indistinct chatter in the background]").
  const MAX_TAG_WORDS = 6;
  const PAUSE_MS = 600;
  const MAX_REPEAT_WORDS = 4;
  // Prefer a missed stumble to deleting an object/subject pair ("tell you you")
  // or emphasis ("no no", "very very"). Only clear unfinished starts qualify.
  const SUBJECT_CONTRACTIONS = new Set([
    "i'm", "i've", "i'll", "i'd",
    "you're", "you've", "you'll", "you'd",
    "we're", "we've", "we'll", "we'd",
    "they're", "they've", "they'll", "they'd",
    "he's", "he'll", "he'd", "she's", "she'll", "she'd", "it's", "it'll",
  ]);
  const RESTART_WORDS = new Set([
    ...SUBJECT_CONTRACTIONS, 'the', 'a', 'an',
    'and', 'but', 'or', 'of', 'to', 'with', 'from', 'for', 'in', 'on', 'at', 'by', 'if', 'because',
    'und', 'aber', 'oder', 'mit', 'và', 'nhưng',
  ]);
  const PRONOUNS = new Map([
    ['en', new Set(['i', 'you', 'we', 'they', 'he', 'she', 'it'])],
    ['de', new Set(['ich', 'du', 'er', 'sie', 'es', 'wir', 'ihr'])],
    ['vi', new Set([
      'tôi', 'tui', 'tớ', 'tao', 'ta', 'mình', 'bạn', 'họ', 'nó',
      'chúng tôi', 'chúng ta', 'chúng mình', 'chúng tớ', 'chúng tao', 'chúng nó',
      'tụi mình', 'tụi tôi', 'tụi tui', 'tụi nó', 'chúng em', 'tụi em', 'các bạn',
    ])],
  ]);
  const ALL_PRONOUNS = new Set([...PRONOUNS.values()].flatMap(forms => [...forms]));
  // These nominative forms cannot normally be the preceding verb's object.
  const SUBJECT_CASE = new Set(['i', 'we', 'they', 'he', 'she', 'ich', 'du', 'er', 'wir']);
  const CLAUSE_LEADS = new Set([...BARE_CONJ, 'that', 'if', 'because', 'dass', 'weil', 'rằng', 'thì', 'nếu', 'vì']);
  const SUBJECTS = new Set([...PRONOUNS.get('en'), ...SUBJECT_CONTRACTIONS]);
  const OPEN_PREFIX_ENDS = new Set(['a', 'an', 'the', 'to', 'like']);
  const PREFIX_ENDS = new Set([
    'am', 'is', 'are', 'was', 'were', 'have', 'has', 'had', 'goes', 'says',
    "don't", "doesn't", "didn't", "can't", 'could', "couldn't", "won't", 'would', "wouldn't",
    'should', "shouldn't", "haven't", "hasn't", "hadn't", 'might', 'must', 'think',
    ...OPEN_PREFIX_ENDS,
  ]);
  const OPEN_CLOSE = { '"': '"', "'": "'", '“': '”', '‘': '’', '«': '»', '(': ')', '（': '）', '「': '」', '『': '』' };
  const CLOSING_MARKS = /["'»”’)}\]）」』]+$/u;
  const NON_ASCII = /[^\x00-\x7F]/;

  const toNfc = (s) => (s ? (NON_ASCII.test(s) ? s.normalize('NFC') : s) : '');
  const cloneWithoutLineBreak = (word, overrides) => {
    const out = { text: word.text, startMs: word.startMs, endMs: word.endMs };
    if (word.speakerStart) out.speakerStart = true;
    if (word.cueStart) out.cueStart = true;
    if (word.estimated) out.estimated = true;
    if (word.preserveLine) out.preserveLine = true;
    if (word.standalone) out.standalone = true;
    if (word.glue) out.glue = true;
    return Object.assign(out, overrides);
  };

  /**
   * "Clean verbatim" captions: drops fillers (um, uh, äh, ờ…) and stumbles
   * ("I I I think", "It's, um, it's"), the way subtitle guidelines ask, and
   * turns "[Music]" tags into a standalone ♪. On auto-generated tracks it also
   * treats isolated "Heat." / "Foreign" ASR guesses as music. Strict cleaning
   * drops every sound tag instead ("[Applause]", "[Laughter]", "[Music]"…),
   * leaving only speech, and drops those isolated guesses too.
   * Works on timed words { text, startMs, endMs }. Pure, no DOM.
   * Single responsibility: disfluency detection and removal.
   */
  class Disfluency {
    /**
     * @param aggressive also treat "like", "you know", "I mean" (…) as fillers
     * @param drop       kinds that clean() removes (default: both)
     */
    constructor({ aggressive = false, drop = ['filler', 'repeat'], textUtils = null } = {}) {
      this.aggressive = aggressive;
      this.drop = new Set(drop);
      this.text = textUtils || loadDep('TextUtils', './text-utils.js');
    }

    /** Index-aligned kinds: 'filler' | 'repeat' | undefined. */
    detect(words, { language, previousWord } = {}) {
      const baseLang = language ? language.toLowerCase().split(/[-_]/)[0] : '';
      const trackPronouns = baseLang ? PRONOUNS.get(baseLang) : undefined;
      const pronouns = language ? trackPronouns : ALL_PRONOUNS;
      const isEnOrAny = !baseLang || baseLang === 'en';
      const nWords = words.length;
      const wordKeys = new Array(nWords);
      const kinds = new Array(nWords);
      for (let i = 0; i < nWords; i++) {
        const word = words[i];
        const k = this.text.comparableWord(toNfc(word?.text));
        wordKeys[i] = k;
        // Manual captions are already edited. A repeated phrase there is a lyric
        // ("về nhà về nhà"), not a stumble, and a filler-shaped word was typed on purpose.
        // German "er" means "he". It is a hesitation on an English track.
        kinds[i] = word?.estimated || !FILLERS.has(k) || trackPronouns?.has(k) ? undefined : 'filler';
      }
      const key = (i) => wordKeys[i];
      const first = words[0];
      const joinsPrevious = first && !first.speakerStart && !first.cueStart &&
        previousWord && first.startMs - previousWord.endMs < PAUSE_MS;

      // Sentence ends, actual pauses, speaker changes and manual cues are hard
      // boundaries. In particular, "do I do? I" is not an ABAB stumble.
      const runs = [];
      let run = [];
      const close = () => { if (run.length) runs.push(run); run = []; };
      for (let i = 0; i < nWords; i++) {
        const word = words[i];
        const prev = i > 0 ? words[i - 1] : null;
        if (word.speakerStart || word.cueStart || (prev &&
          (this.text.sentenceIsComplete(prev.text) || word.startMs - prev.endMs >= PAUSE_MS))) close();
        const tagEnd = word.text.charCodeAt(0) === 91 ? this._bracketEnd(words, i, MAX_TAG_WORDS) : -1;
        if (tagEnd >= i) {
          close();
          for (; i <= tagEnd; i++) kinds[i] = undefined;
          i--;
        } else if (word.estimated || word.standalone || !wordKeys[i]) close();
        else run.push(i);
      }
      close();

      for (let r = 0; r < runs.length; r++) {
        const indices = runs[r];
        const beforeRun = indices[0] === 0 && joinsPrevious ? previousWord : null;
        if (this.aggressive) {
          for (let n = 0; n < indices.length; n++) {
            const i = indices[n];
            for (const phrase of AGGRESSIVE_PHRASES) {
              if (phrase.every((p, j) => key(indices[n + j]) === p)) {
                phrase.forEach((_, j) => { kinds[indices[n + j]] = 'filler'; });
              }
            }
            // "like" as a filler only when set off by commas ("And, like, when …").
            const commaBefore = n > 0 && words[indices[n - 1]].text.endsWith(',');
            if (wordKeys[i] === 'like' && (words[i].text.endsWith(',') || commaBefore)) kinds[i] = 'filler';
          }
        }
        // Look through hesitation fillers, retaining the last unfinished start.
        const content = [];
        for (let k = 0; k < indices.length; k++) {
          if (!kinds[indices[k]]) content.push(indices[k]);
        }
        const cLen = content.length;
        for (let n = 0; n < cLen; n++) {
          const maxSize = Math.min(MAX_REPEAT_WORDS, (cLen - n) >> 1);
          const firstKey = wordKeys[content[n]];
          for (let size = maxSize; size >= 1; size--) {
            // Fast rejection before allocating slices or checking phrase sets:
            // the candidate prefix must actually repeat at `n + size`.
            if (firstKey !== wordKeys[content[n + size]]) continue;
            let matchesNext = true;
            for (let j = 1; j < size; j++) {
              if (wordKeys[content[n + j]] !== wordKeys[content[n + size + j]]) {
                matchesNext = false;
                break;
              }
            }
            if (!matchesNext) continue;

            const keys = new Array(size);
            for (let j = 0; j < size; j++) keys[j] = wordKeys[content[n + j]];
            const subject = size === 1 ? firstKey : keys.join(' ');
            const pronoun = Boolean(pronouns?.has(subject));
            if (!pronoun && !this._restartPrefix(keys)) continue;

            let lastCopy = n + size;
            while (lastCopy + 2 * size <= cLen) {
              let more = true;
              for (let j = 0; j < size; j++) {
                if (keys[j] !== wordKeys[content[lastCopy + size + j]]) {
                  more = false;
                  break;
                }
              }
              if (!more) break;
              lastCopy += size;
            }

            // content skips fillers, so a gap between copies records a hesitation.
            const hasFiller = content[lastCopy] - content[n] > lastCopy - n;
            const adjacentPair = size === 1 && lastCopy === n + 1 && !hasFiller;
            const after = lastCopy + size;
            const before = n > 0 ? words[content[n - 1]] : beforeRun;
            const contraction = size === 1 && isEnOrAny && SUBJECT_CONTRACTIONS.has(subject);
            const restart = pronoun
              ? this._isSubjectRestart(subject, before, words, content, n, after)
              : contraction
                ? this._isContractionRestart(words, content, n, after, hasFiller)
                : !adjacentPair;
            const lastWord = words[content[after - 1]];
            if (restart && this._hasRestartContext(keys, before, lastWord, after < cLen, hasFiller, contraction)) {
              for (let j = n; j < lastCopy; j++) kinds[content[j]] = 'repeat';
            }
            // The final copy can itself start a longer phrase ("I I I was I was ready").
            n = lastCopy - 1;
            break;
          }
        }
      }
      return kinds;
    }

    _hasRestartContext(keys, before, lastWord, hasNextWord, hasFiller, contraction = false) {
      const pause = this.text.pauseAfter(lastWord.text);
      if (contraction) {
        return hasNextWord && (!pause || hasFiller);
      }
      if (keys.length === 1) {
        // A chunk can cut off "so I I". An intervening "uh" also distinguishes
        // a restart from an isolated repeated reply, even at the end of a run.
        return hasNextWord || hasFiller || (before && !this.text.sentenceIsComplete(before.text) && !pause);
      }
      // A comma can introduce the rest of an unfinished phrase ("I was like, happy").
      // A complete reply ("I am, I am, and proud of it") keeps both copies.
      return hasNextWord && (!pause || (pause === 'clause' && OPEN_PREFIX_ENDS.has(keys.at(-1))));
    }

    /** Subject+auxiliary contractions ("I'll I'll go", "I'm I'm sorry") cannot repeat grammatically. */
    _isContractionRestart(words, content, start, end, hasFiller) {
      for (let i = start; i < end; i++) {
        const text = words[content[i]].text;
        if (i > start && !/^\p{L}/u.test(text)) return false;
        if (!hasFiller && i < end - 1 && this.text.pauseAfter(text)) return false;
        const trailing = text.match(/[^\p{L}\p{M}\p{N}]+$/u)?.[0];
        if (trailing && [...trailing].some(mark => CLOSING_MARKS.test(mark))) return false;
      }
      return true;
    }

    _isSubjectRestart(subject, before, words, content, start, end) {
      // "Họ hỏi tôi tôi nghĩ gì" and "I told you you were right" need both copies.
      // For forms shared by subjects and objects, look for a clause opening.
      if (before && !SUBJECT_CASE.has(subject) && !this.text.pauseAfter(before.text) &&
          !CLAUSE_LEADS.has(this.text.comparableWord(before.text.normalize('NFC'))) &&
          !/^["“‘«「『]/u.test(words[content[start]].text)) return false;

      // An opening quote may precede the restart and punctuation may separate attempts.
      // A closing quote between copies ("by “I” I mean…") gives them separate roles.
      for (let i = start; i < end; i++) {
        const text = words[content[i]].text;
        if (i > start && !/^\p{L}/u.test(text)) return false;
        const trailing = text.match(/[^\p{L}\p{M}\p{N}]+$/u)?.[0];
        if (trailing && [...trailing].some(mark => CLOSING_MARKS.test(mark))) return false;
      }
      return true;
    }

    _restartPrefix(keys) {
      if (keys.length === 1) return RESTART_WORDS.has(keys[0]);
      if (keys.length === 2 && BARE_CONJ.has(keys[0]) && keys[1] === 'then') return true;
      const clause = BARE_CONJ.has(keys[0]) ? keys.slice(1) : keys;
      return clause.length >= 2 && SUBJECTS.has(clause[0]) && PREFIX_ENDS.has(clause.at(-1));
    }

    /**
     * "[Music]" (possibly spanning words, like "[âm nhạc]") -> one standalone ♪
     * covering the tag's time; consecutive tags merge into a single note.
     */
    replaceMusicTags(words) {
      let out = null;
      for (let i = 0; i < words.length; i++) {
        const w = words[i];
        if (w.text.charCodeAt(0) !== 91) {
          if (out) out.push(w);
          continue;
        }
        const end = this._bracketEnd(words, i);
        const inner = end < 0 ? null : (end === i ? w.text : words.slice(i, end + 1).map((x) => x.text).join(' '));
        const tag = inner?.replace(/^\[|\]\p{P}*$/gu, '').trim().toLowerCase();
        if (!tag || !MUSIC_TAGS.has(tag)) {
          if (out) out.push(w);
          continue;
        }
        if (!out) out = words.slice(0, i);
        const prev = out[out.length - 1];
        if (prev?.text === MUSIC_NOTE && !w.speakerStart && !w.cueStart &&
          w.startMs - prev.endMs < PAUSE_MS) {
          out[out.length - 1] = { ...prev, endMs: Math.max(prev.endMs, words[end].endMs) };
        } else {
          out.push(cloneWithoutLineBreak(w, { text: MUSIC_NOTE, endMs: words[end].endMs, standalone: true }));
        }
        i = end;
      }
      return out || words;
    }

    /**
     * Isolated "Heat." / "Foreign" on an auto-generated track -> one standalone ♪.
     * Consecutive notes merge when they sit closer than a pause, matching [Music].
     */
    replaceAsrMusicWords(words, previousWord = null) {
      let out = null;
      for (let i = 0; i < words.length; i++) {
        const w = words[i];
        if (!this._isIsolatedAsrMusicWord(words, i, previousWord)) {
          if (out) out.push(w);
          continue;
        }
        if (!out) out = words.slice(0, i);
        const prev = out[out.length - 1];
        if (prev?.text === MUSIC_NOTE && !w.speakerStart && !w.cueStart &&
          w.startMs - prev.endMs < PAUSE_MS) {
          out[out.length - 1] = { ...prev, endMs: Math.max(prev.endMs, w.endMs) };
        } else {
          out.push(cloneWithoutLineBreak(w, { text: MUSIC_NOTE, standalone: true }));
        }
      }
      return out || words;
    }

    /**
     * Drops isolated "Heat." / "Foreign" guesses. Their time stays a gap, like a
     * dropped sound tag. A dropped word's speaker or cue start moves to the next kept word.
     */
    dropAsrMusicWords(words, previousWord = null) {
      let out = null;
      let carryCueStart = false;
      let carrySpeakerStart = false;
      for (let i = 0; i < words.length; i++) {
        const w = words[i];
        if (this._isIsolatedAsrMusicWord(words, i, previousWord)) {
          if (!out) out = words.slice(0, i);
          if (w.cueStart) carryCueStart = true;
          if (w.speakerStart) carrySpeakerStart = true;
          continue;
        }
        let word = w;
        if (carryCueStart && !word.cueStart) word = { ...word, cueStart: true };
        if (carrySpeakerStart && !word.speakerStart) word = { ...word, speakerStart: true };
        carryCueStart = false;
        carrySpeakerStart = false;
        if (out) out.push(word);
      }
      return out || words;
    }

    /**
     * True when this word is a one-word "Heat" / "Foreign" utterance, not part of
     * a longer phrase such as "turn up the heat."
     */
    _isIsolatedAsrMusicWord(words, i, previousWord) {
      const word = words[i];
      if (!word || word.standalone) return false;
      if (!ASR_MUSIC_WORDS.has(this.text.comparableWord(toNfc(word.text)))) return false;
      const prev = i > 0 ? words[i - 1] : previousWord;
      const next = words[i + 1];
      return this._startsUtterance(prev, word) && this._endsUtterance(word, next);
    }

    _startsUtterance(prev, word) {
      if (!prev || prev.standalone || word.speakerStart || word.cueStart) return true;
      if (this.text.sentenceIsComplete(prev.text)) return true;
      return Number.isFinite(word.startMs) && Number.isFinite(prev.endMs) &&
        word.startMs - prev.endMs >= PAUSE_MS;
    }

    _endsUtterance(word, next) {
      if (this.text.sentenceIsComplete(word.text) || !next) return true;
      if (next.speakerStart || next.cueStart || next.standalone) return true;
      return Number.isFinite(next.startMs) && Number.isFinite(word.endMs) &&
        next.startMs - word.endMs >= PAUSE_MS;
    }

    /**
     * Without "[Applause]", "[Laughter]", "[Music]" and other sound tags. A tag's
     * sentence stop stays on the word before it; its time is not absorbed (the pause
     * is real). A tag that opened a caption cue hands that cue start to the cue's next
     * word. "[ __ ]" is YouTube's bleeped swear word, not a sound: it stays.
     */
    dropSoundTags(words) {
      return this._dropSoundTags(words).words;
    }

    /** dropSoundTags, plus the words that directly follow a dropped tag. */
    _dropSoundTags(words) {
      const out = [];
      const afterTag = new WeakSet();
      let follows = false; // the next kept word comes right after a dropped tag
      let carryCueStart = false;
      let carrySpeakerStart = false;
      for (let i = 0; i < words.length; i++) {
        const w = words[i];
        const end = w.text.charCodeAt(0) === 91 ? this._bracketEnd(words, i, MAX_TAG_WORDS) : -1;
        const inner = end < 0 ? '' : (end === i ? w.text : words.slice(i, end + 1).map((x) => x.text).join(' '));
        if (!inner || !/\p{L}/u.test(inner)) {
          let word = w;
          if (carryCueStart && !word.cueStart) word = { ...word, cueStart: true };
          if (carrySpeakerStart && !word.speakerStart) word = { ...word, speakerStart: true };
          if (follows) afterTag.add(word);
          out.push(word);
          follows = false;
          carryCueStart = false;
          carrySpeakerStart = false;
          continue;
        }
        const terminal = words[end].text.match(/\]\p{P}*?([.!?…。！？؟]+)\p{P}*$/u)?.[1];
        const prev = out[out.length - 1];
        if (terminal && prev && !prev.standalone && !words[i].speakerStart && !carrySpeakerStart) {
          const text = this._repairTerminal(prev.text, terminal);
          if (text !== prev.text) out[out.length - 1] = { ...prev, text };
        }
        if (words[i].cueStart) carryCueStart = true;
        if (words[i].speakerStart) carrySpeakerStart = true;
        follows = true;
        i = end;
      }
      return { words: out, afterTag };
    }

    /**
     * Index of the word closing a "[…]" tag that starts at i (max `span` words), or -1.
     * The first "]" decides: it closes the tag when only punctuation follows it ("]。").
     */
    _bracketEnd(words, i, span = 3) {
      return this.text.soundTagEnd(words, i, span);
    }

    /** Only unmatched opening/closing marks survive removal of a quoted filler. */
    _droppedPunctuation(text) {
      let opening = text.match(/^["'“‘«(（「『]+/u)?.[0] || '';
      const suffix = text.match(/[^\p{L}\p{N}]+$/u)?.[0] || '';
      const terminal = suffix.match(/[.!?…。！？؟]+/u)?.[0] || '';
      let closing = [...suffix].filter(c => CLOSING_MARKS.test(c)).join('');
      // "um", (uh), and nested pairs disappear together. A leading quote in
      // '"Uh hello"' still moves to hello; its closing quote is on a kept word.
      while (opening && closing && OPEN_CLOSE[opening.at(-1)] === closing[0]) {
        opening = opening.slice(0, -1);
        closing = closing.slice(1);
      }
      return { opening, terminal, closing };
    }

    /** Add a missing stop before existing closers, without duplicating either. */
    _repairTerminal(text, terminal, closing = '') {
      const existing = text.match(CLOSING_MARKS)?.[0] || '';
      let body = existing ? text.slice(0, -existing.length) : text;
      if (terminal && !/[.!?…。！？؟;:；：؛]$/u.test(body)) {
        body = body.replace(/[,，、،]$/u, '') + terminal;
      }
      let overlap = Math.min(existing.length, closing.length);
      while (overlap && !existing.endsWith(closing.slice(0, overlap))) overlap--;
      return body + existing + closing.slice(overlap);
    }

    /**
     * Marks non-music "[…]" sound tags ("[Applause]", "[Laughter]"…) as standalone
     * so they get their own clean chunk instead of fusing onto surrounding speech.
     * "[ __ ]" (bleeped word) has no letters and stays inline.
     */
    _isolateSoundTags(words) {
      let out = null;
      for (let i = 0; i < words.length; i++) {
        const w = words[i];
        if (w.text.charCodeAt(0) !== 91) {
          if (out) out.push(w);
          continue;
        }
        const end = this._bracketEnd(words, i, MAX_TAG_WORDS);
        const inner = end < 0 ? '' : (end === i ? w.text : words.slice(i, end + 1).map((x) => x.text).join(' '));
        if (!inner || !/\p{L}/u.test(inner)) {
          if (out) out.push(w);
          continue;
        }
        if (end === i && w.standalone && !w.lineBreak) {
          if (out) out.push(w);
          continue;
        }
        if (!out) out = words.slice(0, i);
        out.push(cloneWithoutLineBreak(w, { text: inner, endMs: words[end].endMs, standalone: true }));
        i = end;
      }
      return out || words;
    }

    /**
     * Returns a new word list without fillers and repeats, kept well-formed:
     * a dropped word's terminal punctuation moves to the previous word, a
     * dropped sentence-initial capital passes to the next word, and the
     * previous word absorbs the dropped time (so no fake pause splits chunks).
     * Unchanged words are shared with the input; repaired words are cloned on
     * demand so a typical clean track does not duplicate every word object.
     * strict: also drop every sound tag, "[Music]" included (see dropSoundTags).
     * auto: the track is auto-generated or auto-translated, so isolated "Heat."
     * and "Foreign" guesses can be treated as music.
     */
    clean(words, { strict = false, language, previousWord, auto = false } = {}) {
      words = this.text.withSpeakerBoundaries(words);
      let afterTag = null;
      if (strict) ({ words, afterTag } = this._dropSoundTags(words));
      else words = this._isolateSoundTags(this.replaceMusicTags(words));
      const kinds = this.detect(words, { language, previousWord });
      const out = [];
      const owned = new WeakSet(); // clones made here; safe to repair again later
      let capitalizeNext = false;
      let opening = '';
      let speakerStart = false;
      let cueStart = false;
      let previousOriginalEndMs = null;
      // Right after a dropped sound tag the pause is real: words dropped there
      // ("[Applause] um anyway") give the word before the tag none of their time.
      let pauseBefore = false;
      words.forEach((word, i) => {
        if (word.speakerStart) {
          // A removed filler-only turn must not donate punctuation to another speaker.
          opening = '';
          capitalizeNext = false;
          speakerStart = true;
        }
        if (word.cueStart) cueStart = true;
        if (afterTag?.has(word) || word.speakerStart || word.cueStart ||
          (i && word.startMs - words[i - 1].endMs >= PAUSE_MS)) pauseBefore = true;
        if (!this.drop.has(kinds[i])) {
          pauseBefore = false;
          let { text } = word;
          // A ♪ cue is not a word: the capital waits for the word after it.
          if (capitalizeNext && !word.standalone) {
            text = text.replace(/\p{L}/u, letter => letter.toLocaleUpperCase());
            capitalizeNext = false;
          }
          if (opening && !word.standalone) {
            text = opening + text;
            opening = '';
          }
          const boundary = (speakerStart && !word.speakerStart) || (cueStart && !word.cueStart);
          if (text === word.text && !boundary) out.push(word);
          else {
            const clone = { ...word, text };
            if (speakerStart) clone.speakerStart = true;
            if (cueStart) clone.cueStart = true;
            owned.add(clone);
            out.push(clone);
          }
          speakerStart = false;
          cueStart = false;
          previousOriginalEndMs = word.endMs;
          return;
        }
        let prev = out[out.length - 1];
        const { opening: lead, terminal, closing } = this._droppedPunctuation(word.text);
        opening += lead;
        const startsSentence = !prev || speakerStart || cueStart || this.text.sentenceIsComplete(prev.text);
        if ((startsSentence || lead) && /^["'“‘«(（「『]*\p{Lu}/u.test(word.text)) capitalizeNext = true;
        // A new sentence, speaker, cue or real pause never extends the previous word.
        if (startsSentence) pauseBefore = true;
        // Long hesitations are real pauses, even without ASR punctuation.
        const longHesitation = prev && word.endMs - previousOriginalEndMs >= 1000;
        if (longHesitation) pauseBefore = true;
        if (!prev || prev.standalone || speakerStart || cueStart) return;
        if (!owned.has(prev)) {
          prev = { ...prev };
          owned.add(prev);
          out[out.length - 1] = prev;
        }
        if (terminal || closing) {
          prev.text = this._repairTerminal(prev.text, terminal, closing);
        } else if (kinds[i] === 'filler' && BARE_CONJ.has(this.text.comparableWord(prev.text))) {
          prev.text = prev.text.replace(/,(["'»”’)]*)$/u, '$1');
        }
        // Once a chain becomes a real pause, undo earlier partial absorption
        // too, so several short fillers cannot hide a long hesitation.
        if (longHesitation) prev.endMs = previousOriginalEndMs;
        else if (!pauseBefore) prev.endMs = Math.max(prev.endMs, word.endMs);
      });
      if (!auto) return out;
      return strict ? this.dropAsrMusicWords(out, previousWord) : this.replaceAsrMusicWords(out, previousWord);
    }
  }

  Disfluency.MUSIC_NOTE = MUSIC_NOTE;

  const api = { Disfluency };
  globalThis.YTSC = Object.assign(globalThis.YTSC || {}, api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
