(() => {
  'use strict';

  // Untimed prose and lyrics have the same payload shape. Preserve a manual
  // cue only when it fits two balanced lines; longer cues need short chunks.
  const MAX_PRESERVED_LINE_CHARS = 64;
  // Broadcast CEA-608 / SCC captions paint on 1-2 characters per video frame
  // (~33 ms at 29.97 fps, ~40 ms at 25 fps), slicing words across segs.
  const MAX_PAINT_ON_STEP_MS = 60;
  // Scripts written without inter-word spaces; adjacent segs there can still be
  // separate word-timed ASR tokens rather than a sliced word.
  const UNSPACED_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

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
     */
    parseWords(payload, { asr = false } = {}) {
      if (!Array.isArray(payload?.events)) return [];
      const events = [...payload.events].sort(
        (a, b) => Number(a?.tStartMs || 0) - Number(b?.tStartMs || 0)
      );
      // Most cues already have a newline: a formatted subtitle, not a lyric line.
      const formatted = this._formattedTrack(events);
      // Broadcast paint-on tracks emit 1-2 chars per frame (~33 ms): not word timing.
      const paintOnTrack = this._isPaintOnTrack(events);
      // Windows with explicit aAppend "\n" breaks scroll line by line (not pop-on lyrics).
      const rollupWindows = new Set(
        events.filter((event) => this.text.isRollupBreak(event)).map((event) => event.wWinId ?? null)
      );
      // A plain manual track may contain lyrics or prose. Include one-word
      // cues like "stay", but leave a stream of single-word ASR events alone.
      const manualLines = !asr && !formatted && this._manualLineTrack(events, paintOnTrack, rollupWindows);

      // Pass 1: which words each event adds. Rolling windows repeat the previous
      // window's words; keep only new ones. Untimed captions only count as a
      // window when the new line extends the previous one ("Was" → "Was bedeutet").
      // Sharing a word or two, or repeating the line, is a lyric, not a window.
      const blocks = [];
      const previousBlocks = new Map();
      const pendingSpeakers = new Set();
      const untimedEndMs = new Map(); // caption window -> end of its last untimed block
      events.forEach((event, i) => {
        const windowId = event.wWinId ?? null;
        if (this.text.isRollupBreak(event)) {
          // A roll-up newline starts a fresh line, not a growing replay of the previous one.
          previousBlocks.delete(windowId);
          if (!event.segs.some(seg => seg.isSpeakerChange)) return;
        }
        const startMs = Number(event?.tStartMs);
        if (!Number.isFinite(startMs)) return;
        let endMs = this._eventEndMs(event, startMs);
        if (endMs <= startMs) {
          const nextStart = Number(events[i + 1]?.tStartMs);
          endMs = nextStart > startMs ? nextStart : startMs + 1800;
        }
        const carriedSpeaker = pendingSpeakers.has(windowId);
        const tokens = this._eventTokens(event, startMs, endMs, null, paintOnTrack);
        const eventWords = this.text.withSpeakerBoundaries(tokens);
        if (eventWords.length) {
          if (carriedSpeaker) eventWords[0] = { ...eventWords[0], speakerStart: true };
          pendingSpeakers.delete(windowId);
        }
        if (tokens.at(-1)?.text === '>>') pendingSpeakers.add(windowId);
        const texts = eventWords.map((w) => w.text);
        if (!texts.length) return;
        const previous = previousBlocks.get(windowId);
        const prevTexts = previous?.words.map(w => w.text) || [];
        const overlap = this.merger.overlapSize(prevTexts, texts);
        const hasOffsets = this._hasWordOffsets(event, paintOnTrack);
        // Display intervals overlap even when somebody says the same words
        // again. Timed words are a replay only when their speech times agree.
        const grew = this._windowGrew(prevTexts, texts, overlap);
        // Repeated leading markers also occur in updates of the same growing
        // window. Only a strict extension of an unfinished, overlapping turn
        // can reuse one; a separately carried marker always starts a new turn.
        const sameMarkedWindow = previous?.words[0].speakerStart && grew &&
          startMs < previous.endMs && !this.text.sentenceIsComplete(prevTexts.at(-1));
        const rolling = !carriedSpeaker && (hasOffsets
          ? previous && (previous.hasOffsets || previous.words.length === 1) && overlap > 0 && eventWords.slice(0, overlap).every((word, j) =>
            Math.abs(word.startMs - previous.words[previous.words.length - overlap + j].startMs) <= 20)
          : (!eventWords[0].speakerStart || sameMarkedWindow) && (formatted
            ? overlap >= 2 || (overlap >= 1 && (event.aAppend || overlap === prevTexts.length))
            : grew));
        const drop = rolling && startMs <= previous.endMs + 1000 ? overlap : 0;
        // Two-line ASR blocks roll up: the previous block leaves the screen when
        // this block's second line is said. That is the only line timing we get.
        // Overlapping manual cues don't roll up, so they never use it.
        const lastLineMs = asr && !hasOffsets ? untimedEndMs.get(windowId) : null;
        blocks.push({ event, startMs, endMs, hasOffsets, rolling, drop, lastLineMs, carriedSpeaker });
        if (hasOffsets) untimedEndMs.delete(windowId);
        else untimedEndMs.set(windowId, endMs);
        previousBlocks.set(windowId, { words: eventWords, hasOffsets, endMs });
      });

      // Pass 2, backwards: time each event's new words. An untimed block stays on
      // screen after its words were said (ASR can arrive as two-line blocks that
      // each overlap the next by seconds). Spreading its words over that whole
      // span would interleave them with the next block's ("or two of Grand before
      // Theft"), so they end where the next block in the same caption window says
      // its first new word. A repeat adds no words, so it is no cutoff.
      const nextNewWordMs = new Map();
      for (let b = blocks.length - 1; b >= 0; b--) {
        const block = blocks[b];
        const { event, startMs, hasOffsets, rolling, lastLineMs } = block;
        const windowId = event.wWinId ?? null;
        let endMs = block.endMs;
        const cutoff = nextNewWordMs.get(windowId);
        const baseStartMs = hasOffsets ? startMs : startMs + (Number(event.segs?.[0]?.tOffsetMs) || 0);
        if (!hasOffsets && cutoff > baseStartMs && cutoff < endMs) endMs = cutoff;
        // Grouped only now: window overlap and manual-line detection count real words.
        const eventWords = this._groupSoundTags(
          this._eventWords(event, startMs, endMs, lastLineMs, paintOnTrack).slice(block.drop)
        );
        if (block.carriedSpeaker && eventWords.length) eventWords[0] = { ...eventWords[0], speakerStart: true };
        block.words = eventWords;
        if (!eventWords.length) continue;
        nextNewWordMs.set(windowId, eventWords[0].startMs);
        // Untimed manual cues may be lyrics or prose. Keep short lines whole,
        // including one-word lyrics, but don't let a long sentence bypass the
        // chunk limits just because its word timing is estimated.
        if (manualLines && !hasOffsets && !rolling && !rollupWindows.has(windowId)) {
          const preserveLine = eventWords.map((w) => w.text).join(' ').length <= MAX_PRESERVED_LINE_CHARS;
          for (const word of eventWords) word.estimated = true;
          if (preserveLine) {
            for (const word of eventWords) word.preserveLine = true;
          } else {
            for (const word of eventWords) delete word.lineBreak;
          }
          eventWords[0].cueStart = true;
        }
      }
      let words = blocks.flatMap((block) => block.words);

      words.sort((a, b) => a.startMs - b.startMs);
      // An event can also open with a mark that belongs to the previous event's last word.
      words = this._attachPunctuation(words);
      words.forEach((word, i) => {
        const nextStart = words[i + 1]?.startMs;
        if (nextStart > word.startMs) word.endMs = Math.min(word.endMs, nextStart);
        // ASR events stay on screen long after their last word was spoken.
        // Manual word intervals span the authored cue continuously. Capping
        // those would invent silence inside a slow cue when it is chunked.
        if (!word.estimated) {
          word.endMs = Math.min(word.endMs, (word.lastStartMs ?? word.startMs) + (word.timed ? 1200 : 2000));
        }
        if (word.endMs <= word.startMs) word.endMs = word.startMs + 300;
        delete word.timed;
        delete word.lastStartMs;
        // The newline in a formatted cue is how YouTube fits the window, not a
        // second line we should show. Short chunks replace it.
        if (formatted) delete word.lineBreak;
      });
      return words;
    }

    /**
     * True when this untimed track has a manual line: two or more words that
     * are not just a rolling window growing ("Was" → "Was bedeutet").
     */
    _manualLineTrack(events, paintOnTrack = false, rollupWindows = new Set()) {
      if (events.some((event) => this._hasWordOffsets(event, paintOnTrack))) return false;
      let manualLines = 0;
      let prevTexts = [];
      for (const event of events) {
        if (this.text.isRollupBreak(event) || rollupWindows.has(event.wWinId ?? null)) continue;
        // Tokenized exactly as parseWords does, so both agree on what a window is.
        const texts = this._eventWords(event, 0, 0, null, paintOnTrack).map((w) => w.text);
        if (!texts.length) continue;
        const grew = this._windowGrew(prevTexts, texts, this.merger.overlapSize(prevTexts, texts));
        prevTexts = texts;
        if (!grew && texts.length >= 2) manualLines++;
      }
      return manualLines > 0;
    }

    /** An untimed rolling window: the new line is the previous one plus more words ("Was" → "Was bedeutet"). */
    _windowGrew(prevTexts, texts, overlap) {
      return prevTexts.length > 0 && overlap === prevTexts.length && texts.length > prevTexts.length;
    }

    /** True when cues already wrap themselves (more with a newline than without). */
    _formattedTrack(events) {
      let broken = 0;
      let plain = 0;
      for (const event of events) {
        const raw = this.text.rawEventText(event);
        if (!raw.replace(/\s+/g, '')) continue;
        if (raw.includes('\n')) broken++;
        else plain++;
      }
      return broken > plain;
    }

    _rawHasOffsets(event) {
      const segs = Array.isArray(event?.segs) ? event.segs : [];
      return segs.length > 1 && segs.slice(1).every((s) => s.tOffsetMs != null);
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
      if (!/\S$/u.test(a) || !/^\S/u.test(b)) return false;
      const aLast = [...a].at(-1);
      const bFirst = [...b][0];
      if (UNSPACED_SCRIPT.test(aLast) || UNSPACED_SCRIPT.test(bFirst)) return false;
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
      return segs.every((seg) => [...(seg.utf8 || '')].length <= 2);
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
     * The words of one event, each with a time. Untimed text is spread by
     * spoken weight. `lastLineMs`, when it falls inside the event, is when the
     * second of two lines starts, so each line is spread over its own span.
     */
    _eventWords(event, startMs, endMs, lastLineMs = null, paintOnTrack = false) {
      return this.text.withSpeakerBoundaries(this._eventTokens(event, startMs, endMs, lastLineMs, paintOnTrack));
    }

    /** Retain trailing markers here so parseWords can carry them across events. */
    _eventTokens(event, startMs, endMs, lastLineMs = null, paintOnTrack = false) {
      let segs = Array.isArray(event?.segs) ? event.segs : [];
      const hasOffsets = this._hasWordOffsets(event, paintOnTrack);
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
          .map((line) => this.text.splitWords(line))
          .filter((line) => line.length);
        if (groups.length === 2 && lastLineMs > startMs + baseOffset && lastLineMs < endMs) {
          segs = [
            { texts: groups[0], tOffsetMs: baseOffset },
            { texts: groups[1], tOffsetMs: lastLineMs - startMs, lineBreakAt: new Set([0]) },
          ];
        } else {
          const texts = [];
          const lineBreakAt = new Set();
          for (const line of groups) {
            if (texts.length) lineBreakAt.add(texts.length);
            texts.push(...line);
          }
          segs = [{ utf8: '', tOffsetMs: baseOffset, texts, lineBreakAt }];
        }
      }

      const out = [];
      let prevSeg = null;
      segs.forEach((seg, i) => {
        const texts = seg.texts || this.text.splitWords(seg.utf8);
        if (!texts.length && seg.isSpeakerChange) texts.push('>>');
        const joinPrev = hasOffsets && this._joinsMidWord(prevSeg, seg, segs[i + 1]);
        prevSeg = joinPrev ? { ...prevSeg, utf8: (prevSeg.utf8 || '') + (seg.utf8 || '') } : seg;
        if (!texts.length) return;
        const segStart = startMs + Number(seg.tOffsetMs || 0);
        const next = segs[i + 1];
        const segEnd = Math.max(segStart, next ? startMs + Number(next.tOffsetMs) : endMs);
        const weights = texts.map((text) => this._spokenWeight(text));
        const total = weights.reduce((n, w) => n + w, 0);
        let offset = 0;
        texts.forEach((text, wordIndex) => {
          const wStart = segStart + ((segEnd - segStart) * offset) / total;
          offset += weights[wordIndex];
          const wEnd = segStart + ((segEnd - segStart) * offset) / total;
          if (wordIndex === 0 && joinPrev && out.length) {
            const last = out[out.length - 1];
            last.text += text;
            last.endMs = Math.round(wEnd);
            last.timed = last.timed && texts.length === 1;
            last.lastStartMs = Math.round(wStart);
            return;
          }
          const word = {
            text,
            startMs: Math.round(wStart),
            endMs: Math.round(wEnd),
            timed: hasOffsets && texts.length === 1,
          };
          if (seg.lineBreakAt?.has(wordIndex)) word.lineBreak = true;
          if (wordIndex === 0 && seg.isSpeakerChange) word.speakerStart = true;
          out.push(word);
        });
      });
      // Punctuation can arrive as its own seg (", " or " !"). Fold it across the whole
      // event, so a repeated window tokenizes the same however its segs are cut.
      return this._attachPunctuation(out);
    }

    /**
     * A sound tag is one sound, so one word. Spread over a long last seg, the words
     * of "[ca hát]" would otherwise straddle the next event's speech once sorted.
     * The tag lasts as long as its last word would have (`lastStartMs`).
     */
    _groupSoundTags(words) {
      return this.text.groupSoundTags(words, (first, last, text) => ({
        ...first, text, endMs: last.endMs, timed: last.timed, lastStartMs: last.startMs,
      }));
    }

    /**
     * How long a word takes to say, in characters, for spreading untimed text:
     * its length, a gap after it, and a longer one for the pause after a comma
     * or sentence end. Measured against word-timed ASR of the same speech.
     */
    _spokenWeight(text) {
      const pause = this.text.pauseAfter(text);
      if (pause === 'sentence') return text.length + 9;
      if (pause === 'clause') return text.length + 4;
      return text.length + 1;
    }

    /** A folded mark keeps its word's timing: a lingering mark is not speech. */
    _attachPunctuation(words) {
      return this.text.attachPunctuation(words, (w) => w.text, (w, text) => ({ ...w, text }));
    }

    _eventEndMs(event, startMs) {
      const segs = Array.isArray(event?.segs) ? event.segs : [];
      const eventDur = Number(event?.dDurationMs) || 0;
      const segEnd = Math.max(
        0,
        ...segs.map((s) => Number(s.tOffsetMs || 0) + Number(s.dDurationMs || 0))
      );
      const dur = Math.max(eventDur, segEnd);
      return startMs + (dur > 0 ? dur : 0);
    }
  }

  const api = { Json3Parser };
  globalThis.YTSC = Object.assign(globalThis.YTSC || {}, api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
