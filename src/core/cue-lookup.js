(() => {
  'use strict';

  /**
   * Binary-search lookup of the active cue at a given playback time.
   * Supports both plain cue arrays and CompactCues without allocating per frame.
   * Single responsibility: time -> cue. Pure, no DOM.
   */
  class CueLookup {
    constructor() {
      this._lastCues = null;
      this._lastIndex = -1;
    }

    /** Drops the cached cue-list reference so released timelines can be garbage collected. */
    reset() {
      this._lastCues = null;
      this._lastIndex = -1;
    }

    atTime(cues, timeMs) {
      const len = cues?.length || 0;
      if (!len) return null;
      const compact = typeof cues.cueAt === 'function';
      // O(1) fast path for sequential playback (same cue, inter-cue gap, or immediate next cue).
      if (cues === this._lastCues) {
        const i = this._lastIndex;
        if (i >= 0 && i < len) {
          const curStart = compact ? cues.startMsAt(i) : cues[i].startMs;
          if (curStart <= timeMs) {
            const hasNext = i + 1 < len;
            const nextStart = hasNext ? (compact ? cues.startMsAt(i + 1) : cues[i + 1].startMs) : Infinity;
            if (!hasNext || nextStart > timeMs) {
              const curEnd = compact ? cues.endMsAt(i) : cues[i].endMs;
              return timeMs < curEnd ? (compact ? cues.cueAt(i) : cues[i]) : null;
            }
            const hasAfter = i + 2 < len;
            const afterStart = hasAfter ? (compact ? cues.startMsAt(i + 2) : cues[i + 2].startMs) : Infinity;
            if (!hasAfter || afterStart > timeMs) {
              this._lastIndex = i + 1;
              const nextEnd = compact ? cues.endMsAt(i + 1) : cues[i + 1].endMs;
              return timeMs < nextEnd ? (compact ? cues.cueAt(i + 1) : cues[i + 1]) : null;
            }
          }
        }
      }
      let low = 0;
      let high = len - 1;
      let candidateIdx = -1;
      while (low <= high) {
        const mid = (low + high) >> 1;
        const midStart = compact ? cues.startMsAt(mid) : cues[mid].startMs;
        if (midStart <= timeMs) {
          candidateIdx = mid;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }
      this._lastCues = cues;
      this._lastIndex = candidateIdx;
      if (candidateIdx < 0) return null;
      const endMs = compact ? cues.endMsAt(candidateIdx) : cues[candidateIdx].endMs;
      return timeMs < endMs ? (compact ? cues.cueAt(candidateIdx) : cues[candidateIdx]) : null;
    }

    /**
     * Returns the most recent cue that ended within `maxGapMs` before `timeMs`
     * (used when pausing just after a spoken phrase finishes).
     */
    recentBefore(cues, timeMs, maxGapMs = 1500) {
      const len = cues?.length || 0;
      if (!len || maxGapMs <= 0) return null;
      const compact = typeof cues.cueAt === 'function';
      let low = 0;
      let high = len - 1;
      let idx = -1;
      while (low <= high) {
        const mid = (low + high) >> 1;
        const midStart = compact ? cues.startMsAt(mid) : cues[mid].startMs;
        if (midStart <= timeMs) {
          idx = mid;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }
      if (idx < 0) return null;
      const endMs = compact ? cues.endMsAt(idx) : cues[idx].endMs;
      if (timeMs < endMs || timeMs - endMs > maxGapMs) return null;
      return compact ? cues.cueAt(idx) : cues[idx];
    }
  }

  function cueAtTime(cues, timeMs) {
    return new CueLookup().atTime(cues, timeMs);
  }

  const api = { CueLookup, cueAtTime };
  globalThis.YTSC = Object.assign(globalThis.YTSC || {}, api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
