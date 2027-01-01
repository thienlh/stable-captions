(() => {
  'use strict';

  // Untimed prose and lyrics have the same payload shape. Preserve a manual
  // cue only when it fits two balanced lines; longer cues need short chunks.
  const MAX_PRESERVED_LINE_CHARS = 64;
  // Broadcast CEA-608 / SCC captions paint on 1-2 characters per video frame
  // (~33 ms at 29.97 fps, ~40 ms at 25 fps), slicing words across segs.
  const MAX_PAINT_ON_STEP_MS = 60;
  // Auto-translated ASR tracks (`tlang=`) preserve the source event's last
  // word onset, then interpolate interior offsets uniformly. Allow ~1 word
  // after that last onset so real pauses stay pauses without cutting speech.
  const TRANSLATED_TAIL_MS = 500;
  // Unpunctuated word-timed ASR often flushes a sentence-final word onto the
  // start of the next event, anchoring it exactly 1000 ms before the next
  // utterance starts instead of where it was spoken before the pause.
  const ASR_PRE_PAUSE_OFFSET_MS = 1000;
  const MIN_SHIFTED_TAIL_GAP_MS = 250;
  const MAX_SHIFTED_TAIL_GAP_MS = 30000;
  const HAN = /\p{Script=Han}/gu;
  const isAsciiSpace = (c) => c === 32 || (c >= 9 && c <= 13);
  const isAsciiAlnum = (c) => (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57);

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

  function isSoundTag(text) {
    if (!text) return false;
    const s = typeof text === 'string' ? text : String(text);
    const len = s.length;
    return len >= 2 && s.charCodeAt(0) === 91 && s.charCodeAt(len - 1) === 93;
  }

  const withoutLineBreak = (word) => {
    const clean = { text: word.text, startMs: word.startMs, endMs: word.endMs };
    if (word.speakerStart) clean.speakerStart = true;
    if (word.estimated) clean.estimated = true;
    if (word.preserveLine) clean.preserveLine = true;
    if (word.cueStart) clean.cueStart = true;
    if (word.glue) clean.glue = true;
    return clean;
  };

  const loadDep = (key, path) => {
    if (globalThis.YTSC?.[key]) return globalThis.YTSC[key];
    if (typeof require !== 'undefined') return require(path)[key];
    throw new Error(`YTSC dependency missing: ${key}`);
  };

  /**
   * Turns a YouTube timedtext JSON3 payload into timed words for the chunker.
   * Handles ASR per-word offsets, rolling ASR windows, and manual caption lines.
   * Single responsibility: JSON3 -> timed words. No DOM, no fetch.
   */
  class Json3Parser {
    constructor({ textUtils = null, merger = null } = {}) {
      this.text = textUtils || loadDep('TextUtils', './text-utils.js');
      this.merger = merger || new (loadDep('RollingTextMerger', './rolling-merger.js'))();
    }

    /**
     * JSON3 -> flat list of timed words { text, startMs, endMs }.
     * ASR tracks carry per-word seg offsets. Plain manual lines (no offsets, and
     * the track does not already break lines itself) are `estimated`: timing is
     * only the line's span spread by length, and the first word is `cueStart`.
     * Bounded cues also get `preserveLine` so the chunker keeps them together.
     * Estimated timing alone never disables chunk limits. A one-word lyric cue
     * gets the same flags, so it is not glued to the previous line or dropped as a filler.
     * The overlay still highlights from those times; `h` turns that off.
     * Formatted captions that already contain newlines stay on the old path:
     * short chunks and the same highlight.
     * `asr` says the track is auto-generated (`kind=asr`), so untimed two-line
     * blocks roll up and the previous block's end times the second line.
     * `translated` says the track is auto-translated (`tlang=`), where YouTube's
     * intra-event `tOffsetMs` steps are uniformly interpolated rather than real
     * speech onsets.
     */
    parseWords(payload, { asr = false, translated = false } = {}) {
      const rawEvents = payload?.events;
      if (!Array.isArray(rawEvents)) return [];
      // Avoid copying and sorting the event array when YouTube already delivered it in order.
      let eventsSorted = true;
      let prevEventStart = -Infinity;
      for (let i = 0; i < rawEvents.length; i++) {
        const s = Number(rawEvents[i]?.tStartMs || 0);
        if (s < prevEventStart) { eventsSorted = false; break; }
        prevEventStart = s;
      }
      const events = eventsSorted
        ? rawEvents
        : [...rawEvents].sort((a, b) => Number(a?.tStartMs || 0) - Number(b?.tStartMs || 0));
      // Most cues already have a newline: a formatted subtitle, not a lyric line.
      const formatted = this._formattedTrack(events);
      // Broadcast paint-on tracks emit 1-2 chars per frame (~33 ms): not word timing.
      const paintOnTrack = this._isPaintOnTrack(events);
      const rollupWindows = new Set();
      for (let i = 0; i < events.length; i++) {
        if (this.text.isRollupBreak(events[i])) rollupWindows.add(events[i].wWinId ?? null);
      }
      // Track internal timing metadata outside word objects so we never call
      // `delete` on words (which transitions them to slow dictionary mode in V8/JSC).
      this._timed = new Set();
      this._lastStart = new Map();
      this._continuous = new Set();
      try {
      // A plain manual track may contain lyrics or prose. Include one-word
      // cues like "stay", but leave a stream of single-word ASR events alone.
      const manualLines = !asr && !formatted && this._manualLineTrack(events, paintOnTrack, rollupWindows, translated);

      // Pass 1: which words each event adds. Rolling windows repeat the previous
      // window's words; keep only new ones. Untimed captions only count as a
      // window when the new line extends the previous one ("Was" → "Was bedeutet").
      // Sharing a word or two, or repeating the line, is a lyric, not a window.
      const blocks = [];
      const previousBlocks = new Map();
      const pendingSpeakers = new Set();
      const untimedEndMs = new Map(); // caption window -> end of its last untimed block
      for (let i = 0; i < events.length; i++) {
        const event = events[i];
        const windowId = event.wWinId ?? null;
        if (this.text.isRollupBreak(event)) {
          // A roll-up newline starts a fresh line, not a growing replay of the previous one.
          previousBlocks.delete(windowId);
          if (!event.segs.some(seg => seg.isSpeakerChange)) continue;
        }
        const startMs = Number(event?.tStartMs);
        if (!Number.isFinite(startMs)) continue;
        let endMs = this._eventEndMs(event, startMs);
        if (endMs <= startMs) {
          const nextStart = Number(events[i + 1]?.tStartMs);
          endMs = nextStart > startMs ? nextStart : startMs + 1800;
        }
        const carriedSpeaker = pendingSpeakers.has(windowId);
        const hasOffsets = !translated && this._hasWordOffsets(event, paintOnTrack);
        const tokens = this._eventTokens(event, startMs, endMs, null, paintOnTrack, hasOffsets);
        const eventWords = this._withSpeakerBoundaries(tokens);
        if (eventWords.length) {
          if (carriedSpeaker) {
            const first = eventWords[0];
            const clone = { ...first, speakerStart: true };
            if (this._timed.has(first)) this._timed.add(clone);
            if (this._lastStart.has(first)) this._lastStart.set(clone, this._lastStart.get(first));
            eventWords[0] = clone;
          }
          pendingSpeakers.delete(windowId);
        }
        if (tokens.length && tokens[tokens.length - 1].text === '>>') pendingSpeakers.add(windowId);
        const nWords = eventWords.length;
        if (!nWords) continue;
        const texts = new Array(nWords);
        for (let k = 0; k < nWords; k++) texts[k] = eventWords[k].text;
        const previous = previousBlocks.get(windowId);
        const prevTexts = previous ? previous.texts : null;
        const overlap = prevTexts ? this.merger.overlapSize(prevTexts, texts) : 0;
        // Display intervals overlap even when somebody says the same words
        // again. Timed words are a replay only when their speech times agree.
        const grew = prevTexts ? this._windowGrew(prevTexts, eventWords, overlap) : false;
        // Repeated leading markers also occur in updates of the same growing
        // window. Only a strict extension of an unfinished, overlapping turn
        // can reuse one; a separately carried marker always starts a new turn.
        const sameMarkedWindow = Boolean(previous?.words[0].speakerStart && grew &&
          startMs < previous.endMs && !this.text.sentenceIsComplete(
            prevTexts[prevTexts.length - 1],
            texts[overlap],
            prevTexts[prevTexts.length - 2]
          ));
        let rolling = false;
        if (!carriedSpeaker) {
          if (hasOffsets) {
            if (previous && (previous.hasOffsets || previous.words.length === 1) && overlap > 0) {
              rolling = true;
              const prevBase = previous.words.length - overlap;
              for (let j = 0; j < overlap; j++) {
                if (Math.abs(eventWords[j].startMs - previous.words[prevBase + j].startMs) > 20) {
                  rolling = false;
                  break;
                }
              }
            }
          } else if (!eventWords[0].speakerStart || sameMarkedWindow) {
            // Pieces of an unspaced script are not words: a window repeats whole runs,
            // so an overlap that starts or ends inside one is only a shared phrase.
            const base = previous ? previous.words.length - overlap : 0;
            let runs = 0;
            if (overlap && !previous.words[base].glue && !eventWords[overlap]?.glue) {
              for (let j = 0; j < overlap; j++) if (!eventWords[j].glue) runs++;
            }
            rolling = formatted
              ? runs >= 2 || (runs >= 1 && (Boolean(event.aAppend) || (prevTexts && overlap === prevTexts.length)))
              : grew;
          }
        }
        const drop = rolling && previous && startMs <= previous.endMs + 1000 ? overlap : 0;
        // Two-line ASR blocks roll up: the previous block leaves the screen when
        // this block's second line is said. That is the only line timing we get.
        // Overlapping manual cues don't roll up, so they never use it.
        const lastLineMs = asr && !hasOffsets ? untimedEndMs.get(windowId) : null;
        const edges = asr ? this._spacedEdges(event) : null;
        blocks.push({ event, windowId, startMs, endMs, hasOffsets, rolling, drop, lastLineMs, carriedSpeaker, edges, eventWords });
        if (hasOffsets) untimedEndMs.delete(windowId);
        else untimedEndMs.set(windowId, endMs);
        previousBlocks.set(windowId, { words: eventWords, texts, hasOffsets, endMs });
      }
      previousBlocks.clear();
      untimedEndMs.clear();
      pendingSpeakers.clear();

      // Pass 2, backwards: time each event's new words. An untimed block stays on
      // screen after its words were said (ASR can arrive as two-line blocks that
      // each overlap the next by seconds). Spreading its words over that whole
      // span would interleave them with the next block's ("or two of Grand before
      // Theft"), so they end where the next block in the same caption window says
      // its first new word. A repeat adds no words, so it is no cutoff.
      const nextNewWordMs = new Map();
      let totalWords = 0;
      for (let b = blocks.length - 1; b >= 0; b--) {
        const block = blocks[b];
        const { event, startMs, hasOffsets, rolling, lastLineMs } = block;
        const windowId = event.wWinId ?? null;
        let endMs = block.endMs;
        const speechEnd = translated ? this._translatedSpeechEndMs(event, startMs) : null;
        const boundedByOffsets = Boolean(speechEnd && speechEnd < endMs);
        if (boundedByOffsets) endMs = speechEnd;
        const cutoff = nextNewWordMs.get(windowId);
        const baseStartMs = hasOffsets ? startMs : startMs + (Number(event.segs?.[0]?.tOffsetMs) || 0);
        const clipped = !hasOffsets && cutoff > baseStartMs && cutoff < endMs;
        if (clipped) endMs = cutoff;
        const retimed = clipped || boundedByOffsets;
        // Reuse Pass 1 words when timing is unchanged (all timed ASR blocks, and
        // unclipped untimed blocks without two-line rollup timing).
        let rawWords;
        if (!retimed && !lastLineMs) {
          rawWords = block.drop ? block.eventWords.slice(block.drop) : block.eventWords;
        } else {
          rawWords = this._eventWords(event, startMs, endMs, lastLineMs, paintOnTrack, hasOffsets);
          if (block.drop) rawWords = rawWords.slice(block.drop);
          if (block.carriedSpeaker && rawWords.length) {
            const first = rawWords[0];
            const clone = { ...first, speakerStart: true };
            if (this._timed.has(first)) this._timed.add(clone);
            if (this._lastStart.has(first)) this._lastStart.set(clone, this._lastStart.get(first));
            rawWords[0] = clone;
          }
        }
        // Grouped only now: window overlap and manual-line detection count real words.
        const eventWords = this._groupSoundTags(rawWords);
        if (translated && (clipped || speechEnd)) {
          for (let k = 0; k < eventWords.length; k++) this._continuous.add(eventWords[k]);
        }
        block.words = eventWords;
        block.event = null;
        block.eventWords = null;
        if (!eventWords.length) continue;
        totalWords += eventWords.length;
        nextNewWordMs.set(windowId, eventWords[0].startMs);
        // Untimed manual cues may be lyrics or prose. Keep short lines whole,
        // including one-word lyrics, but don't let a long sentence bypass the
        // chunk limits just because its word timing is estimated.
        if (manualLines && !hasOffsets && !rolling && !rollupWindows.has(windowId)) {
          let lineLen = 0;
          for (let k = 0; k < eventWords.length; k++) lineLen += eventWords[k].text.length + (k && !eventWords[k].glue ? 1 : 0);
          const preserveLine = lineLen <= MAX_PRESERVED_LINE_CHARS;
          for (const word of eventWords) word.estimated = true;
          if (preserveLine) {
            for (const word of eventWords) word.preserveLine = true;
          } else {
            for (let k = 0; k < eventWords.length; k++) {
              const word = eventWords[k];
              if (!word.lineBreak) continue;
              const clean = withoutLineBreak(word);
              if (this._timed.has(word)) this._timed.add(clean);
              if (this._lastStart.has(word)) this._lastStart.set(clean, this._lastStart.get(word));
              eventWords[k] = clean;
            }
          }
          eventWords[0].cueStart = true;
        }
      }
      if (asr && !translated) this._repairShiftedTails(blocks);

      let words = new Array(totalWords);
      // Start times of words that open an ASR line with no space written before them.
      const lineStarts = new Set();
      let spaceBefore = false; // the previous event's text ended in a space
      let wi = 0;
      let sorted = true;
      let lastStart = -Infinity;
      for (let b = 0; b < blocks.length; b++) {
        const bw = blocks[b].words;
        const { edges, drop } = blocks[b];
        if (edges && bw.length) {
          // After dropped replayed words, the first word's own spacing is already known.
          if (!drop && !spaceBefore && !edges.start) lineStarts.add(bw[0].startMs);
          if (!edges.lines) for (const w of bw) if (w.lineBreak) lineStarts.add(w.startMs);
          spaceBefore = edges.end;
        }
        for (let k = 0; k < bw.length; k++) {
          const w = bw[k];
          if (w.startMs < lastStart) sorted = false;
          lastStart = w.startMs;
          words[wi++] = w;
        }
      }

      if (!sorted) words.sort((a, b) => a.startMs - b.startMs);
      // An event can also open with a mark that belongs to the previous event's last word.
      words = this._attachPunctuation(words);
      const timedSet = this._timed;
      const lastStartMap = this._lastStart;
      const continuousSet = this._continuous;
      for (let i = 0; i < words.length; i++) {
        const word = words[i];
        // An ASR line carries on the previous one's text, so no space there either.
        if (asr && i && !word.glue && !word.speakerStart && lineStarts.has(word.startMs) &&
            this.text.joinsUnspaced(words[i - 1].text, word.text)) word.glue = true;
        const nextStart = words[i + 1]?.startMs;
        if (nextStart > word.startMs) word.endMs = Math.min(word.endMs, nextStart);
        // ASR events stay on screen long after their last word was spoken.
        // Manual word intervals and bounded translated events span their cue
        // continuously; capping those would invent silence inside slow cues.
        if (!word.estimated && !continuousSet.has(word)) {
          const base = lastStartMap.has(word) ? lastStartMap.get(word) : word.startMs;
          word.endMs = Math.min(word.endMs, base + (timedSet.has(word) ? 1200 : 2000));
        }
        if (word.endMs <= word.startMs) word.endMs = word.startMs + 300;
        // The newline in a formatted cue is how YouTube fits the window, not a
        // second line we should show. Short chunks replace it.
        if (formatted && word.lineBreak) words[i] = withoutLineBreak(word);
      }
      return words;
      } finally {
        this._timed = null;
        this._lastStart = null;
        this._continuous = null;
      }
    }

    /**
     * Repairs word-timed ASR events where YouTube flushed the previous sentence's
     * final word onto the start of the next line with a synthetic 1000 ms offset
     * before the next utterance ("no it's" --4.7s--> "disgusting"@0 "now"@1000,
     * or "Jimmy" --[Applause]/[Music] 13.7s--> "Fallon"@0 "how"@1000).
     * Pulling that word back to immediately follow the previous speech event's
     * last word restores both its spoken timing and the real pause after it.
     */
    _repairShiftedTails(blocks) {
      const prevByWindow = new Map();
      for (let b = 0; b < blocks.length; b++) {
        const block = blocks[b];
        const bw = block.words;
        if (!bw?.length) continue;
        let hasSpeech = false;
        for (let k = 0; k < bw.length; k++) {
          if (!bw[k].standalone && !isSoundTag(bw[k].text)) { hasSpeech = true; break; }
        }
        const prev = prevByWindow.get(block.windowId);
        if (!hasSpeech) {
          if (bw[0].speakerStart) prevByWindow.delete(block.windowId);
          else if (prev && bw[0].startMs < prev.firstTagStart) prev.firstTagStart = bw[0].startMs;
          continue;
        }
        if (prev && block.hasOffsets && (prev.hasOffsets || prev.words.length === 1) &&
            !block.rolling && !block.drop && bw.length >= 2) {
          const prevLast = prev.words[prev.words.length - 1];
          const cur0 = bw[0];
          const cur1 = bw[1];
          if (cur0.startMs === block.startMs &&
              this._timed?.has(cur0) && !this._lastStart?.has(cur0) &&
              cur1.startMs - cur0.startMs === ASR_PRE_PAUSE_OFFSET_MS &&
              !cur0.speakerStart && !cur0.standalone && !prevLast.standalone &&
              !isSoundTag(cur0.text) && !isSoundTag(prevLast.text) &&
              !this.text.sentenceIsComplete(prevLast.text, cur0.text, prev.words[prev.words.length - 2]?.text) &&
              this.text.comparableWord(cur0.text) !== this.text.comparableWord(cur1.text)) {
            const prevBase = this._lastStart?.has(prevLast) ? this._lastStart.get(prevLast) : prevLast.startMs;
            const spoken = estimatedSpokenMs(prevLast.text);
            const gap = cur0.startMs - prevBase;
            if (gap >= spoken + MIN_SHIFTED_TAIL_GAP_MS && gap <= MAX_SHIFTED_TAIL_GAP_MS) {
              const target = prevBase + spoken;
              const newStart = prev.firstTagStart < Infinity
                ? (prev.firstTagStart > prevBase + 80 ? Math.min(target, prev.firstTagStart - 1) : -1)
                : target;
              if (newStart > prevBase) cur0.startMs = newStart;
            }
          }
        }
        prevByWindow.set(block.windowId, { words: bw, hasOffsets: block.hasOffsets, firstTagStart: Infinity });
      }
    }

    /**
     * True when this untimed track has a manual line: two or more words that
     * are not just a rolling window growing ("Was" → "Was bedeutet").
     */
    _manualLineTrack(events, paintOnTrack = false, rollupWindows = new Set(), translated = false) {
      if (!translated && events.some((event) => this._hasWordOffsets(event, paintOnTrack))) return false;
      let manualLines = 0;
      let prevTexts = [];
      for (const event of events) {
        if (this.text.isRollupBreak(event) || rollupWindows.has(event.wWinId ?? null)) continue;
        // Tokenized exactly as parseWords does, so both agree on what a window is.
        const words = this._eventWords(event, 0, 0, null, paintOnTrack, translated ? false : null);
        const texts = words.map((w) => w.text);
        if (!texts.length) continue;
        const grew = this._windowGrew(prevTexts, words, this.merger.overlapSize(prevTexts, texts));
        prevTexts = texts;
        if (!grew && texts.length >= 2) manualLines++;
      }
      return manualLines > 0;
    }

    /** An untimed rolling window: the new line is the previous one plus more words ("Was" → "Was bedeutet"). */
    _windowGrew(prevTexts, words, overlap) {
      // "今日は" → "今日は晴れ" only shares an opening: unspaced lines grow after a space.
      return prevTexts.length > 0 && overlap === prevTexts.length && words.length > prevTexts.length &&
        !words[overlap].glue;
    }

    /** True when cues already wrap themselves (more with a newline than without). */
    _formattedTrack(events) {
      let broken = 0;
      let plain = 0;
      for (let i = 0; i < events.length; i++) {
        const segs = events[i]?.segs;
        if (!Array.isArray(segs) || !segs.length) continue;
        let hasNonSpace = false;
        let hasNewline = false;
        for (let j = 0; j < segs.length; j++) {
          const u = segs[j]?.utf8;
          if (!u) continue;
          if (!hasNewline && u.indexOf('\n') !== -1) hasNewline = true;
          if (!hasNonSpace && /\S/.test(u)) hasNonSpace = true;
          if (hasNonSpace && hasNewline) break;
        }
        if (!hasNonSpace) continue;
        if (hasNewline) broken++;
        else plain++;
      }
      return broken > plain;
    }

    _rawHasOffsets(event) {
      const segs = event?.segs;
      if (!Array.isArray(segs) || segs.length <= 1) return false;
      for (let i = 1; i < segs.length; i++) {
        if (segs[i].tOffsetMs == null) return false;
      }
      return true;
    }

    _avgSegStepMs(segs) {
      const first = Number(segs[0].tOffsetMs || 0);
      const last = Number(segs[segs.length - 1].tOffsetMs);
      return (last - first) / (segs.length - 1);
    }

    /** True when `cur` continues the spaced-script word at the end of `prev`. */
    _joinsMidWord(prev, cur, next = null) {
      if (!prev || !cur || cur.isSpeakerChange) return false;
      const a = prev.utf8 || '';
      const b = cur.utf8 || '';
      if (!a.length || !b.length) return false;
      // Fast ASCII whitespace rejection: most ASR segments begin with a leading space.
      if (isAsciiSpace(b.charCodeAt(0)) || isAsciiSpace(a.charCodeAt(a.length - 1))) return false;
      if (!/\S$/u.test(a) || !/^\S/u.test(b)) return false;
      const aLast = a.charCodeAt(a.length - 1) < 128 ? a[a.length - 1] : [...a].at(-1);
      const bFirst = b.charCodeAt(0) < 128 ? b[0] : [...b][0];
      // Adjacent segs of an unspaced script can still be separate word-timed
      // ASR tokens rather than a sliced word.
      if ((aLast.charCodeAt(0) >= 128 && this.text.isUnspaced(aLast)) ||
          (bFirst.charCodeAt(0) >= 128 && this.text.isUnspaced(bFirst))) return false;
      // Don't glue across complete sound tags ("[Music]" + "Hello") or speaker markers (">>" + "Hello").
      const aTrim = a.trim();
      const bTrim = b.trim();
      if (/\[[^[\]]*\]$/u.test(a) || /^\[[^[\]]*\]/u.test(b)) return false;
      if ((aTrim === '>>' && !b.startsWith('>')) || (bTrim === '>>' && !a.endsWith('>'))) return false;
      // Standalone opening/closing marks are folded by _attachPunctuation so the word keeps its onset/end.
      if (this.text.punctuationSide(aTrim) === 'next') return false;
      const nextText = next?.utf8 || '';
      if (this.text.punctuationSide(bTrim) === 'prev' && (!next || !/^\S/u.test(nextText))) return false;
      return true;
    }

    /** True when every segment fits a 1-2 character CEA-608 broadcast frame. */
    _isFrameSized(segs) {
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i].utf8 || '';
        if (s.length <= 2) continue;
        if (s.length > 4 || [...s].length > 2) return false;
      }
      return true;
    }

    /**
     * Broadcast paint-on captions (CEA-608 / SCC) emit 1-2 characters per video
     * frame (~33 ms), slicing words across segs. Those offsets are serial line
     * ticks, not speech timing.
     */
    _isPaintOnEvent(event) {
      if (!this._rawHasOffsets(event)) return false;
      const segs = event.segs;
      if (this._avgSegStepMs(segs) > MAX_PAINT_ON_STEP_MS || !this._isFrameSized(segs)) return false;
      return segs.some((seg, i) => i > 0 && this._joinsMidWord(segs[i - 1], seg, segs[i + 1]));
    }

    _isPaintOnTrack(events) {
      let offsetEvents = 0;
      let paintOn = 0;
      for (const event of events) {
        if (!this._rawHasOffsets(event)) continue;
        offsetEvents++;
        if (this._isPaintOnEvent(event)) paintOn++;
      }
      return paintOn > 0 && paintOn * 2 >= offsetEvents;
    }

    _hasWordOffsets(event, paintOnTrack = false) {
      if (!this._rawHasOffsets(event)) return false;
      if (this._isPaintOnEvent(event)) return false;
      if (paintOnTrack && this._avgSegStepMs(event.segs) <= MAX_PAINT_ON_STEP_MS && this._isFrameSized(event.segs)) {
        return false;
      }
      return true;
    }

    /**
     * Speech end inferred from a translated event's last segment offset.
     * YouTube divides [0, lastSrcOffset] evenly across translated words, so
     * interior offsets are synthetic while the last offset still tracks speech end.
     */
    _translatedSpeechEndMs(event, startMs) {
      if (!this._rawHasOffsets(event)) return null;
      const segs = event.segs;
      const baseOffset = Number(segs[0]?.tOffsetMs) || 0;
      const lastOffset = Number(segs[segs.length - 1]?.tOffsetMs);
      if (!Number.isFinite(lastOffset) || lastOffset <= baseOffset) return null;
      return startMs + lastOffset + TRANSLATED_TAIL_MS;
    }

    /**
     * The words of one event, each with a time. Untimed text is spread by
     * spoken weight. `lastLineMs`, when it falls inside the event, is when the
     * second of two lines starts, so each line is spread over its own span.
     */
    _eventWords(event, startMs, endMs, lastLineMs = null, paintOnTrack = false, hasOffsetsOverride = null) {
      return this._withSpeakerBoundaries(this._eventTokens(event, startMs, endMs, lastLineMs, paintOnTrack, hasOffsetsOverride));
    }

    _withSpeakerBoundaries(tokens) {
      const out = [];
      let marker = null;
      const timedSet = this._timed;
      const lastStartMap = this._lastStart;
      for (let i = 0; i < tokens.length; i++) {
        const word = tokens[i];
        if (word.text === '>>') {
          marker = word;
          continue;
        }
        if (marker) {
          const clone = {
            ...word,
            speakerStart: true,
            startMs: marker.endMs === word.startMs ? marker.startMs : word.startMs,
          };
          if (timedSet?.has(word)) timedSet.add(clone);
          if (lastStartMap?.has(word)) lastStartMap.set(clone, lastStartMap.get(word));
          out.push(clone);
          marker = null;
        } else {
          out.push(word);
        }
      }
      return out;
    }

    /** Retain trailing markers here so parseWords can carry them across events. */
    _eventTokens(event, startMs, endMs, lastLineMs = null, paintOnTrack = false, hasOffsetsOverride = null) {
      let segs = Array.isArray(event?.segs) ? event.segs : [];
      const hasOffsets = hasOffsetsOverride !== null ? hasOffsetsOverride : this._hasWordOffsets(event, paintOnTrack);
      if (!hasOffsets) {
        // Keep flags even on empty/whitespace segments or later segments of an
        // untimed cue. Normalization below attaches each marker to its next word.
        const baseOffset = Number(segs[0]?.tOffsetMs) || 0;
        const raw = segs.map(seg => {
          const text = seg.utf8 || '';
          return seg.isSpeakerChange && !/^\s*>>(?=\s|$)/u.test(text) ? ` >> ${text}` : text;
        }).join('');
        // Authored captions put a line break in the text, not in a separate event.
        const groups = raw
          .split(/\r?\n+/)
          .map((line) => this._splitLine(line))
          .filter((line) => line.texts.length);
        if (groups.length === 2 && lastLineMs > startMs + baseOffset && lastLineMs < endMs) {
          segs = [
            { ...groups[0], tOffsetMs: baseOffset },
            { ...groups[1], tOffsetMs: lastLineMs - startMs, lineBreakAt: new Set([0]) },
          ];
        } else {
          const texts = [];
          const lineBreakAt = new Set();
          const glueAt = new Set();
          for (const line of groups) {
            if (texts.length) lineBreakAt.add(texts.length);
            for (const i of line.glueAt) glueAt.add(texts.length + i);
            texts.push(...line.texts);
          }
          segs = [{ utf8: '', tOffsetMs: baseOffset, texts, lineBreakAt, glueAt }];
        }
      }

      const out = [];
      let prevSeg = null;
      const segCount = segs.length;
      const timedSet = this._timed;
      const lastStartMap = this._lastStart;
      for (let i = 0; i < segCount; i++) {
        const seg = segs[i];
        const texts = seg.texts || this.text.splitWords(seg.utf8);
        if (!texts.length && seg.isSpeakerChange) texts.push('>>');
        const joinPrev = hasOffsets && this._joinsMidWord(prevSeg, seg, segs[i + 1]);
        const glue = hasOffsets && !joinPrev && this.text.joinsUnspaced(prevSeg?.utf8, seg.utf8);
        prevSeg = joinPrev ? { ...prevSeg, utf8: (prevSeg.utf8 || '') + (seg.utf8 || '') } : seg;
        const nTexts = texts.length;
        if (!nTexts) continue;
        const segStart = startMs + Number(seg.tOffsetMs || 0);
        const next = segs[i + 1];
        const segEnd = Math.max(segStart, next ? startMs + Number(next.tOffsetMs) : endMs);
        if (nTexts === 1) {
          const text = texts[0];
          const wStart = Math.round(segStart);
          const wEnd = Math.round(segEnd);
          if (joinPrev && out.length) {
            const last = out[out.length - 1];
            last.text += text;
            last.endMs = wEnd;
            lastStartMap?.set(last, wStart);
            continue;
          }
          const word = { text, startMs: wStart, endMs: wEnd };
          if (hasOffsets) timedSet?.add(word);
          if (seg.lineBreakAt?.has(0)) word.lineBreak = true;
          if (seg.isSpeakerChange) word.speakerStart = true;
          if (glue) word.glue = true;
          out.push(word);
          continue;
        }
        const weights = new Array(nTexts);
        let total = 0;
        for (let k = 0; k < nTexts; k++) {
          const w = this._spokenWeight(texts[k], seg.glueAt);
          weights[k] = w;
          total += w;
        }
        const span = segEnd - segStart;
        let offset = 0;
        for (let wordIndex = 0; wordIndex < nTexts; wordIndex++) {
          const text = texts[wordIndex];
          const wStart = segStart + (span * offset) / total;
          offset += weights[wordIndex];
          const wEnd = segStart + (span * offset) / total;
          if (wordIndex === 0 && joinPrev && out.length) {
            const last = out[out.length - 1];
            last.text += text;
            last.endMs = Math.round(wEnd);
            timedSet?.delete(last);
            lastStartMap?.set(last, Math.round(wStart));
            continue;
          }
          const word = {
            text,
            startMs: Math.round(wStart),
            endMs: Math.round(wEnd),
          };
          if (seg.lineBreakAt?.has(wordIndex)) word.lineBreak = true;
          if (wordIndex === 0 && seg.isSpeakerChange) word.speakerStart = true;
          if (seg.glueAt?.has(wordIndex) || (glue && wordIndex === 0)) word.glue = true;
          out.push(word);
        }
      }
      // Punctuation can arrive as its own seg (", " or " !"). Fold it across the whole
      // event, so a repeated window tokenizes the same however its segs are cut.
      return this._attachPunctuation(out);
    }

    /** Where an event's text has a written space: at its start, its end, or beside a line break. */
    _spacedEdges(event) {
      const raw = this.text.rawEventText(event);
      return {
        start: /^[\r\n]*[^\S\r\n]/u.test(raw),
        end: /[^\S\r\n][\r\n]*$/u.test(raw),
        lines: /[^\S\r\n][\r\n]|\n[^\S\r\n]/u.test(raw),
      };
    }

    /** An untimed line's words; `glueAt` holds those written without a space before them. */
    _splitLine(line) {
      const texts = [];
      const glueAt = new Set();
      for (const token of this.text.splitWords(line)) {
        const parts = this.text.splitUnspaced(token);
        for (let i = 0; i < parts.length; i++) {
          if (i) glueAt.add(texts.length);
          texts.push(parts[i]);
        }
      }
      return { texts, glueAt };
    }

    /**
     * A sound tag is one sound, so one word. Spread over a long last seg, the words
     * of "[ca hát]" would otherwise straddle the next event's speech once sorted.
     * The tag lasts as long as its last word would have (`lastStartMs`).
     */
    _groupSoundTags(words) {
      const timedSet = this._timed;
      const lastStartMap = this._lastStart;
      return this.text.groupSoundTags(words, (first, last, text) => {
        const merged = { ...first, text, endMs: last.endMs };
        if (timedSet?.has(last)) timedSet.add(merged);
        lastStartMap?.set(merged, last.startMs);
        return merged;
      });
    }

    /**
     * How long a word takes to say, in characters, for spreading untimed text:
     * its length, a gap after it, and a longer one for the pause after a comma
     * or sentence end. Measured against word-timed ASR of the same speech.
     */
    _spokenWeight(text, glueAt = null) {
      const pause = this.text.pauseAfter(text);
      // No gap follows a piece of an unspaced line, and one kanji is about two kana long.
      if (glueAt?.size) return text.length + (text.match(HAN)?.length || 0) + (pause === 'sentence' ? 9 : pause ? 4 : 0);
      if (pause === 'sentence') return text.length + 9;
      if (pause === 'clause') return text.length + 4;
      return text.length + 1;
    }

    /** A folded mark keeps its word's timing: a lingering mark is not speech. */
    _attachPunctuation(words) {
      const timedSet = this._timed;
      const lastStartMap = this._lastStart;
      const continuousSet = this._continuous;
      return this.text.attachPunctuation(words, (w) => w.text, (w, text) => {
        const cloned = { ...w, text };
        if (timedSet?.has(w)) timedSet.add(cloned);
        if (lastStartMap?.has(w)) lastStartMap.set(cloned, lastStartMap.get(w));
        if (continuousSet?.has(w)) continuousSet.add(cloned);
        return cloned;
      });
    }

    _eventEndMs(event, startMs) {
      const segs = event?.segs;
      let dur = Number(event?.dDurationMs) || 0;
      if (Array.isArray(segs)) {
        for (let i = 0; i < segs.length; i++) {
          const s = segs[i];
          const end = (Number(s.tOffsetMs) || 0) + (Number(s.dDurationMs) || 0);
          if (end > dur) dur = end;
        }
      }
      return startMs + (dur > 0 ? dur : 0);
    }
  }

  const api = { Json3Parser };
  globalThis.YTSC = Object.assign(globalThis.YTSC || {}, api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
