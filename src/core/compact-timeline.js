(() => {
  'use strict';

  // Bit flags packed into one Uint8Array per word instead of sparse optional properties.
  const FLAG_SPEAKER_START = 1;
  const FLAG_LINE_BREAK = 2;
  const FLAG_STANDALONE = 4;
  const FLAG_ESTIMATED = 8;
  const FLAG_PRESERVE_LINE = 16;
  const FLAG_CUE_START = 32;
  const FLAG_GLUE = 64;

  const MAX_UINT16 = 0xffff;
  const MAX_UINT32 = 0xffffffff;

  function analyzeTimeRanges(items, count) {
    let u32Start = true;
    let u32End = true;
    let u16Dur = true;
    for (let i = 0; i < count; i++) {
      const s = items[i].startMs;
      const e = items[i].endMs;
      if (!Number.isInteger(s) || s < 0 || s > MAX_UINT32) {
        u32Start = false;
        u16Dur = false;
      }
      if (!Number.isInteger(e) || e < 0 || e > MAX_UINT32) {
        u32End = false;
        u16Dur = false;
      } else if (u16Dur) {
        const d = e - s;
        if (d < 0 || d > MAX_UINT16) u16Dur = false;
      }
      if (!u32Start && !u32End) break;
    }
    return { u32Start, u32End, u16Dur };
  }

  /**
   * Compact Struct-of-Arrays storage for timed caption words.
   * Replaces N heap objects + N string headers + polymorphic flag shapes with
   * flat TypedArrays (Uint32 startMs, Uint16 durations, Uint8 flags, Uint16/32 text
   * offsets) and a single concatenated text buffer.
   * Single responsibility: compact word storage & on-demand materialization. No DOM.
   */
  class CompactWords {
    constructor(length, startMs, endOrDur, endIsDur, flags, textOff, text) {
      this.length = length;
      this.startMs = startMs;
      this._endOrDur = endOrDur;
      this._endIsDur = endIsDur;
      this.flags = flags;
      this.textOff = textOff;
      this.text = text;
    }

    static from(words) {
      if (words instanceof CompactWords) return words;
      const n = Array.isArray(words) ? words.length : 0;
      if (!n) {
        return new CompactWords(
          0,
          new Uint32Array(0),
          new Uint16Array(0),
          true,
          new Uint8Array(0),
          new Uint16Array(1),
          ''
        );
      }
      const { u32Start, u32End, u16Dur } = analyzeTimeRanges(words, n);
      const startMs = u32Start ? new Uint32Array(n) : new Float64Array(n);
      const endOrDur = u16Dur ? new Uint16Array(n) : (u32End ? new Uint32Array(n) : new Float64Array(n));
      const flags = new Uint8Array(n);
      const parts = new Array(n);
      let totalChars = 0;
      for (let i = 0; i < n; i++) {
        const w = words[i];
        const t = typeof w.text === 'string' ? w.text : String(w.text ?? '');
        parts[i] = t;
        totalChars += t.length;
        startMs[i] = w.startMs;
        endOrDur[i] = u16Dur ? (w.endMs - w.startMs) : w.endMs;
        flags[i] =
          (w.speakerStart ? FLAG_SPEAKER_START : 0) |
          (w.lineBreak ? FLAG_LINE_BREAK : 0) |
          (w.standalone ? FLAG_STANDALONE : 0) |
          (w.estimated ? FLAG_ESTIMATED : 0) |
          (w.preserveLine ? FLAG_PRESERVE_LINE : 0) |
          (w.cueStart ? FLAG_CUE_START : 0) |
          (w.glue ? FLAG_GLUE : 0);
      }
      const textOff = totalChars <= MAX_UINT16 ? new Uint16Array(n + 1) : new Uint32Array(n + 1);
      let pos = 0;
      for (let i = 0; i < n; i++) {
        textOff[i] = pos;
        pos += parts[i].length;
      }
      textOff[n] = pos;
      return new CompactWords(n, startMs, endOrDur, u16Dur, flags, textOff, parts.join(''));
    }

    /** Exact approximate byte footprint of the backing TypedArrays + string buffer. */
    get byteLength() {
      return this.startMs.byteLength + this._endOrDur.byteLength +
        this.flags.byteLength + this.textOff.byteLength + this.text.length;
    }

    endMsAt(i) {
      return this._endIsDur ? this.startMs[i] + this._endOrDur[i] : this._endOrDur[i];
    }

    textAt(i) {
      return this.text.slice(this.textOff[i], this.textOff[i + 1]);
    }

    wordAt(i) {
      const f = this.flags[i];
      const start = this.startMs[i];
      const word = {
        text: this.text.slice(this.textOff[i], this.textOff[i + 1]),
        startMs: start,
        endMs: this._endIsDur ? start + this._endOrDur[i] : this._endOrDur[i],
      };
      if (f & FLAG_SPEAKER_START) word.speakerStart = true;
      if (f & FLAG_LINE_BREAK) word.lineBreak = true;
      if (f & FLAG_STANDALONE) word.standalone = true;
      if (f & FLAG_ESTIMATED) word.estimated = true;
      if (f & FLAG_PRESERVE_LINE) word.preserveLine = true;
      if (f & FLAG_CUE_START) word.cueStart = true;
      if (f & FLAG_GLUE) word.glue = true;
      return word;
    }

    sliceRange(start, end) {
      const out = new Array(end - start);
      for (let i = start; i < end; i++) out[i - start] = this.wordAt(i);
      return out;
    }

    captionTextRange(start, end, speakerMarkers = true) {
      if (start >= end) return '';
      const f0 = this.flags[start];
      let out = (speakerMarkers && (f0 & FLAG_SPEAKER_START) ? '>> ' : '') +
        this.text.slice(this.textOff[start], this.textOff[start + 1]);
      for (let i = start + 1; i < end; i++) {
        const wText = this.text.slice(this.textOff[i], this.textOff[i + 1]);
        if (speakerMarkers && (this.flags[i] & FLAG_SPEAKER_START)) out += ` >> ${wText}`;
        else out += this.flags[i] & FLAG_GLUE ? wText : ` ${wText}`;
      }
      return out;
    }

    toArray() {
      return this.sliceRange(0, this.length);
    }

    map(fn) {
      const out = new Array(this.length);
      for (let i = 0; i < this.length; i++) out[i] = fn(this.wordAt(i), i, this);
      return out;
    }

    forEach(fn) {
      for (let i = 0; i < this.length; i++) fn(this.wordAt(i), i, this);
    }

    *[Symbol.iterator]() {
      for (let i = 0; i < this.length; i++) yield this.wordAt(i);
    }
  }

  /**
   * Compact Struct-of-Arrays storage for chunked caption cues.
   * Avoids retaining per-chunk JS objects, per-chunk word sub-arrays, and duplicate
   * chunk.text strings. When built from a source word list (e.g. Clean Verbatim),
   * unchanged words are referenced by compact index into the shared CompactWords
   * buffer and only modified/cloned words are stored in a small override buffer.
   * Materializes only the single active cue on demand and caches it by index so
   * sequential playback frames preserve strict object identity (`===`).
   * Single responsibility: compact cue timeline storage & lookup accessors. No DOM.
   */
  class CompactCues {
    constructor(length, startMs, endOrDur, endIsDur, wordStart, speakerTurn, words, overrides = null, wordMap = null, speakerMarkers = true) {
      this.length = length;
      this.startMs = startMs;
      this._endOrDur = endOrDur;
      this._endIsDur = endIsDur;
      this.wordStart = wordStart;
      this.speakerTurn = speakerTurn; // Int32Array | null (-1 means undefined)
      this._words = words; // CompactWords (shared source or standalone)
      this._overrides = overrides; // CompactWords | null (only modified words)
      this._wordMap = wordMap; // Uint16Array | Uint32Array | null
      this._speakerMarkers = speakerMarkers !== false;
      this._cachedIndex = -1;
      this._cachedCue = null;
    }

    static from(chunks, sourceWords = null, packedSourceWords = null, { speakerMarkers = true } = {}) {
      if (chunks instanceof CompactCues) return chunks;
      const n = Array.isArray(chunks) ? chunks.length : 0;
      if (!n) {
        return new CompactCues(
          0,
          new Uint32Array(0),
          new Uint16Array(0),
          true,
          new Uint16Array(1),
          null,
          CompactWords.from([]),
          null,
          null,
          speakerMarkers
        );
      }
      const { u32Start, u32End, u16Dur } = analyzeTimeRanges(chunks, n);
      const startMs = u32Start ? new Uint32Array(n) : new Float64Array(n);
      const endOrDur = u16Dur ? new Uint16Array(n) : (u32End ? new Uint32Array(n) : new Float64Array(n));
      let hasSpeakerTurn = false;
      let totalWords = 0;
      for (let i = 0; i < n; i++) {
        const c = chunks[i];
        startMs[i] = c.startMs;
        endOrDur[i] = u16Dur ? (c.endMs - c.startMs) : c.endMs;
        const cw = c.words;
        totalWords += cw?.length ? cw.length : 1;
        if (c.speakerTurn !== undefined) hasSpeakerTurn = true;
      }
      const wordStart = totalWords <= MAX_UINT16 ? new Uint16Array(n + 1) : new Uint32Array(n + 1);
      const speakerTurn = hasSpeakerTurn ? new Int32Array(n) : null;
      let cursor = 0;
      for (let i = 0; i < n; i++) {
        const c = chunks[i];
        wordStart[i] = cursor;
        cursor += c.words?.length ? c.words.length : 1;
        if (speakerTurn) speakerTurn[i] = c.speakerTurn !== undefined ? c.speakerTurn : -1;
      }
      wordStart[n] = totalWords;

      // Delta-share against packedSourceWords when available: unchanged words reference
      // their index in packedSourceWords and only modified/cloned words are packed.
      if (Array.isArray(sourceWords) && packedSourceWords instanceof CompactWords && sourceWords.length === packedSourceWords.length) {
        const srcLen = sourceWords.length;
        const refs = new Uint32Array(totalWords);
        const overrides = [];
        let exactIdentity = totalWords === srcLen;
        let srcScan = 0;
        let consecutiveMisses = 0;
        let srcIndex = null; // lazily built only after a long run of misses
        let wi = 0;
        let sharedCount = 0;
        for (let i = 0; i < n; i++) {
          const c = chunks[i];
          const cw = c.words;
          if (!cw?.length) {
            exactIdentity = false;
            refs[wi++] = srcLen + overrides.length;
            overrides.push({ text: c.text ?? '', startMs: c.startMs, endMs: c.endMs });
            consecutiveMisses++;
            continue;
          }
          for (let j = 0; j < cw.length; j++) {
            const w = cw[j];
            let found = -1;
            if (srcScan < srcLen && sourceWords[srcScan] === w) {
              found = srcScan++;
            } else {
              // Bounded lookahead catches short runs of dropped/modified words in O(1) without a Map.
              const limit = Math.min(srcLen, srcScan + 32);
              for (let k = srcScan + 1; k < limit; k++) {
                if (sourceWords[k] === w) {
                  found = k;
                  srcScan = k + 1;
                  break;
                }
              }
              // After a long run of edits/drops (e.g. 32+ word shouting run), resynchronize via
              // a lazily built index map so later unchanged words resume sharing the source buffer.
              if (found < 0 && (srcIndex || consecutiveMisses >= 16)) {
                if (!srcIndex) {
                  srcIndex = new Map();
                  for (let k = srcScan; k < srcLen; k++) {
                    if (!srcIndex.has(sourceWords[k])) srcIndex.set(sourceWords[k], k);
                  }
                }
                const idx = srcIndex.get(w);
                if (idx !== undefined) {
                  found = idx;
                  if (idx >= srcScan) srcScan = idx + 1;
                }
              }
            }
            if (found >= 0) {
              if (found !== wi) exactIdentity = false;
              refs[wi++] = found;
              sharedCount++;
              consecutiveMisses = 0;
            } else {
              exactIdentity = false;
              refs[wi++] = srcLen + overrides.length;
              overrides.push(w);
              consecutiveMisses++;
            }
          }
        }
        if (exactIdentity) {
          return new CompactCues(n, startMs, endOrDur, u16Dur, wordStart, speakerTurn, packedSourceWords, null, null, speakerMarkers);
        }
        if (sharedCount * 2 >= totalWords) {
          const maxRef = srcLen + overrides.length;
          const wordMap = maxRef <= MAX_UINT16 ? new Uint16Array(refs) : refs;
          const packedOverrides = overrides.length ? CompactWords.from(overrides) : null;
          return new CompactCues(n, startMs, endOrDur, u16Dur, wordStart, speakerTurn, packedSourceWords, packedOverrides, wordMap, speakerMarkers);
        }
      }

      const flatWords = new Array(totalWords);
      let wi = 0;
      for (let i = 0; i < n; i++) {
        const c = chunks[i];
        const cw = c.words;
        if (cw?.length) {
          for (let j = 0; j < cw.length; j++) flatWords[wi++] = cw[j];
        } else {
          flatWords[wi++] = { text: c.text ?? '', startMs: c.startMs, endMs: c.endMs };
        }
      }
      const words = CompactWords.from(flatWords);
      return new CompactCues(n, startMs, endOrDur, u16Dur, wordStart, speakerTurn, words, null, null, speakerMarkers);
    }

    get byteLength() {
      return this.startMs.byteLength + this._endOrDur.byteLength + this.wordStart.byteLength +
        (this.speakerTurn ? this.speakerTurn.byteLength : 0) +
        (this._wordMap ? this._wordMap.byteLength : 0) +
        (this._overrides ? this._overrides.byteLength : 0) +
        (this._wordMap ? 0 : this._words.byteLength);
    }

    startMsAt(i) {
      return this.startMs[i];
    }

    endMsAt(i) {
      return this._endIsDur ? this.startMs[i] + this._endOrDur[i] : this._endOrDur[i];
    }

    /**
     * Materializes cue `i` with single-slot caching so consecutive playback frames
     * at the same cue return the identical object reference (zero per-frame allocs).
     */
    cueAt(i) {
      if (i < 0 || i >= this.length) return null;
      if (i === this._cachedIndex && this._cachedCue) return this._cachedCue;
      const cue = this._materialize(i);
      this._cachedIndex = i;
      this._cachedCue = cue;
      return cue;
    }

    _materialize(i) {
      const from = this.wordStart[i];
      const to = this.wordStart[i + 1];
      let words;
      let text;
      if (!this._wordMap) {
        words = this._words.sliceRange(from, to);
        text = this._words.captionTextRange(from, to, this._speakerMarkers);
      } else {
        const len = to - from;
        const srcLen = this._words.length;
        words = new Array(len);
        text = '';
        for (let k = 0; k < len; k++) {
          const ref = this._wordMap[from + k];
          const w = ref < srcLen ? this._words.wordAt(ref) : this._overrides.wordAt(ref - srcLen);
          words[k] = w;
          const mark = this._speakerMarkers && w.speakerStart;
          if (k === 0) text = (mark ? '>> ' : '') + w.text;
          else if (mark) text += ` >> ${w.text}`;
          else text += w.glue ? w.text : ` ${w.text}`;
        }
      }
      const start = this.startMs[i];
      const cue = {
        startMs: start,
        endMs: this._endIsDur ? start + this._endOrDur[i] : this._endOrDur[i],
        text,
        words,
        index: i,
      };
      if (this.speakerTurn && this.speakerTurn[i] >= 0) cue.speakerTurn = this.speakerTurn[i];
      return cue;
    }

    get 0() {
      return this.length ? this.cueAt(0) : undefined;
    }

    at(i) {
      const idx = i < 0 ? this.length + i : i;
      return idx >= 0 && idx < this.length ? this._materialize(idx) : undefined;
    }

    map(fn) {
      const out = new Array(this.length);
      for (let i = 0; i < this.length; i++) out[i] = fn(this._materialize(i), i, this);
      return out;
    }

    forEach(fn) {
      for (let i = 0; i < this.length; i++) fn(this._materialize(i), i, this);
    }

    toArray() {
      return this.map((c) => c);
    }

    *[Symbol.iterator]() {
      for (let i = 0; i < this.length; i++) yield this._materialize(i);
    }
  }

  const api = { CompactWords, CompactCues };
  globalThis.YTSC = Object.assign(globalThis.YTSC || {}, api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
