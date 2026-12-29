(() => {
  'use strict';

  const getTextUtils = () =>
    globalThis.YTSC?.TextUtils || (typeof require !== 'undefined' && require('./text-utils.js').TextUtils);

  /**
   * Measures suffix/prefix word overlap between rolling ASR windows
   * ("Was" -> "Was bedeutet" -> "Was bedeutet das?") so callers keep only new words.
   * Single responsibility: rolling-window overlap detection.
   */
  class RollingTextMerger {
    constructor(textUtils = getTextUtils()) {
      this.text = textUtils;
    }

    /** How many leading words of `nextWords` already end `previousWords`. */
    overlapSize(previousWords, nextWords) {
      const maxOverlap = Math.min(previousWords.length, nextWords.length);
      if (maxOverlap === 0) return 0;

      // Avoid allocating key arrays for the common one-word comparison.
      if (maxOverlap === 1) {
        const previousKey = this.text.comparableWord(previousWords[previousWords.length - 1]);
        const nextKey = this.text.comparableWord(nextWords[0]);
        return previousKey === nextKey ? 1 : 0;
      }

      const previousKeys = this._comparableKeys(
        previousWords,
        previousWords.length - maxOverlap,
        maxOverlap,
      );
      const nextKeys = this._comparableKeys(nextWords, 0, maxOverlap);

      for (let size = maxOverlap; size > 0; size--) {
        if (this._suffixMatchesPrefix(previousKeys, nextKeys, size)) return size;
      }
      return 0;
    }

    _comparableKeys(words, offset, length) {
      const keys = new Array(length);
      for (let i = 0; i < length; i++) {
        keys[i] = this.text.comparableWord(words[offset + i]);
      }
      return keys;
    }

    _suffixMatchesPrefix(previousKeys, nextKeys, size) {
      const previousStart = previousKeys.length - size;
      for (let i = 0; i < size; i++) {
        if (previousKeys[previousStart + i] !== nextKeys[i]) return false;
      }
      return true;
    }
  }

  const api = { RollingTextMerger };
  globalThis.YTSC = Object.assign(globalThis.YTSC || {}, api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
