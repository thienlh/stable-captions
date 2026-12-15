(() => {
  'use strict';

  /**
   * Binary-search lookup of the active cue at a given playback time.
   * Single responsibility: time -> cue. Pure, no DOM.
   */
  class CueLookup {
    constructor() {
      this._lastCues = null;
      this._lastIndex = -1;
    }

    atTime(cues, timeMs) {
      const len = cues.length;
      if (!len) return null;
      // O(1) fast path for sequential playback (same cue, inter-cue gap, or immediate next cue).
      if (cues === this._lastCues) {
        const i = this._lastIndex;
        if (i >= 0 && i < len) {
          const cur = cues[i];
          if (cur.startMs <= timeMs) {
            const next = i + 1 < len ? cues[i + 1] : null;
            if (!next || next.startMs > timeMs) {
              return timeMs < cur.endMs ? cur : null;
            }
            const afterNext = i + 2 < len ? cues[i + 2] : null;
            if (!afterNext || afterNext.startMs > timeMs) {
              this._lastIndex = i + 1;
              return timeMs < next.endMs ? next : null;
            }
          }
        }
      }
      let low = 0;
      let high = len - 1;
      let candidateIdx = -1;
      while (low <= high) {
        const mid = (low + high) >> 1;
        if (cues[mid].startMs <= timeMs) {
          candidateIdx = mid;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }
      this._lastCues = cues;
      this._lastIndex = candidateIdx;
      const candidate = candidateIdx >= 0 ? cues[candidateIdx] : null;
      return candidate && timeMs < candidate.endMs ? candidate : null;
    }
  }

  function cueAtTime(cues, timeMs) {
    return new CueLookup().atTime(cues, timeMs);
  }

  const api = { CueLookup, cueAtTime };
  globalThis.YTSC = Object.assign(globalThis.YTSC || {}, api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
