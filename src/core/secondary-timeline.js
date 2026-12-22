(() => {
  'use strict';

  const loadDep = (key, path) => {
    if (globalThis.YTSC?.[key]) return globalThis.YTSC[key];
    if (typeof require !== 'undefined') return require(path)[key];
    throw new Error(`YTSC dependency missing: ${key}`);
  };

  const DEFAULTS = {
    maxChars: 96, // ~2 compact lines of small text inside the peeking tray
    pauseMs: 900, // silence boundary between sentences/utterances
    softPauseMs: 300, // internal pause preferred when splitting a long unpunctuated run
    holdMs: 500, // brief tail extension when matching near the end of an utterance
    nearestToleranceMs: 400, // fallback tolerance when manual tracks are slightly offset
  };

  /**
   * Turns a secondary track's timed words into calm sentence-level segments for the
   * peeking tray, and matches the segment that best covers the active primary chunk.
   * Single responsibility: secondary words -> sentence segments & overlap matching.
   * Pure, no DOM, no fetch.
   */
  class SecondaryTimeline {
    constructor(options = {}, textUtils = null) {
      this.opts = { ...DEFAULTS, ...options };
      this.text = textUtils || loadDep('TextUtils', './text-utils.js');
    }

    build(words) {
      if (!Array.isArray(words) || !words.length) return [];
      const grouped = this.text.groupSoundTags(this.text.withSpeakerBoundaries(words));
      const segments = [];
      let current = [];

      const flush = (count = current.length) => {
        if (!count) return;
        const slice = count === current.length ? current : current.slice(0, count);
        current = count === current.length ? [] : current.slice(count);
        const text = this._join(slice);
        if (!text) return;
        segments.push({
          startMs: slice[0].startMs,
          endMs: Math.max(slice[slice.length - 1].endMs, slice[0].startMs + 1),
          text,
        });
      };

      for (let i = 0; i < grouped.length; i++) {
        const word = grouped[i];
        if (current.length) {
          const last = current[current.length - 1];
          const hard = Boolean(
            word.speakerStart || word.cueStart || word.standalone || last.standalone ||
            (word.startMs - last.endMs >= this.opts.pauseMs)
          );
          if (hard) {
            flush();
          } else if (this._length(current) + 1 + word.text.length > this.opts.maxChars) {
            flush(this._splitPoint(current) || current.length);
          }
        }
        current.push(word);
        if (!word.preserveLine && this.text.sentenceIsComplete(word.text)) flush();
      }
      if (current.length) flush();

      for (let i = 0; i < segments.length; i++) {
        const nextStart = i + 1 < segments.length ? segments[i + 1].startMs : Infinity;
        segments[i].endMs = Math.max(
          segments[i].startMs + 1,
          Math.min(segments[i].endMs + this.opts.holdMs, nextStart)
        );
      }
      return segments;
    }

    /**
     * Picks the secondary segment with maximum time overlap against the active
     * primary chunk (avoiding drift near a chunk's hold tail), falling back to
     * `timeMs` or a closely adjacent segment when independent manual tracks drift slightly.
     */
    match(segments, primaryChunk, timeMs = null) {
      const len = segments?.length || 0;
      if (!len) return null;

      let pStart = timeMs;
      let pEnd = timeMs != null ? timeMs + 1 : null;
      if (primaryChunk) {
        const words = primaryChunk.words;
        if (Array.isArray(words) && words.length) {
          pStart = words[0].startMs;
          pEnd = Math.max(words[words.length - 1].endMs ?? words[words.length - 1].startMs + 1, pStart + 1);
        } else if (Number.isFinite(primaryChunk.startMs)) {
          pStart = primaryChunk.startMs;
          pEnd = Math.max(primaryChunk.endMs ?? pStart + 1, pStart + 1);
        }
      }
      if (!Number.isFinite(pStart) || !Number.isFinite(pEnd)) return null;

      // Binary search for the first segment that could end after pStart - tolerance.
      const tol = this.opts.nearestToleranceMs;
      let low = 0;
      let high = len - 1;
      let startIdx = len;
      while (low <= high) {
        const mid = (low + high) >> 1;
        if (segments[mid].endMs >= pStart - tol) {
          startIdx = mid;
          high = mid - 1;
        } else {
          low = mid + 1;
        }
      }

      let best = null;
      let bestOverlap = 0;
      let atTime = null;
      let nearest = null;
      let nearestDist = Infinity;

      for (let i = startIdx; i < len; i++) {
        const seg = segments[i];
        if (seg.startMs > pEnd + tol) break;
        const overlap = Math.min(pEnd, seg.endMs) - Math.max(pStart, seg.startMs);
        if (overlap > bestOverlap) {
          bestOverlap = overlap;
          best = seg;
        }
        if (timeMs != null && timeMs >= seg.startMs && timeMs < seg.endMs) {
          atTime = seg;
        }
        const dist = seg.endMs < pStart ? pStart - seg.endMs : (seg.startMs > pEnd ? seg.startMs - pEnd : 0);
        if (dist <= tol && dist < nearestDist) {
          nearestDist = dist;
          nearest = seg;
        }
      }

      return best || atTime || nearest || null;
    }

    _length(words) {
      let n = -1;
      for (let i = 0; i < words.length; i++) n += words[i].text.length + 1;
      return Math.max(0, n);
    }

    _splitPoint(words) {
      if (words.length < 3) return 0;
      // 1. Prefer breaking after the latest clause mark (comma, semicolon, colon).
      for (let i = words.length - 2; i >= 2; i--) {
        if (this.text.pauseAfter(words[i].text) === 'clause') return i + 1;
      }
      // 2. Otherwise prefer the strongest internal silence pause.
      let bestPause = this.opts.softPauseMs;
      let pauseCut = 0;
      for (let i = 2; i < words.length; i++) {
        const gap = words[i].startMs - words[i - 1].endMs;
        if (gap >= bestPause) {
          bestPause = gap;
          pauseCut = i;
        }
      }
      return pauseCut;
    }

    _join(words) {
      let out = '';
      for (let i = 0; i < words.length; i++) {
        const t = words[i].text;
        if (!t) continue;
        out += out ? ` ${t}` : t;
      }
      return out.trim();
    }
  }

  const api = { SecondaryTimeline };
  globalThis.YTSC = Object.assign(globalThis.YTSC || {}, api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
