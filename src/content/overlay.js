(() => {
  'use strict';

  const EMOJI = /[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u;
  const CJK_CHAR = /[\u3000-\u30FF\u3400-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/u;
  const CJK_SCRIPT = /[\u3040-\u30FF\u3400-\u9FFF\uF900-\uFAFF]/u;
  const HAS_TCY = /(?<!\d)\d{2}(?!\d)/;
  const TCY_DIGITS = /(?<!\d)(\d{2})(?!\d)/g;
  // Match styles.css: 8px player-edge inset, 5%-of-player-height lift steps, 44px control clearance.
  const EDGE_INSET = 8;
  const LIFT_STEP_RATIO = 0.05;
  const CONTROLS_OFFSET = 44;
  const GUIDE_FALLBACK_RADIUS = 8;
  const GUIDE_DOT_PITCH = 8;
  const GUIDE_STROKE_INSET = 1.5;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  // One-shot WAAPI keyframes for Shift+K/J feedback: no retained classes, timers, or animationend races.
  const NUDGE_KEYFRAMES = {
    'hop-up': [
      { transform: 'scale(1)' },
      { transform: 'scale(0.95, 1.09)', offset: 0.35 },
      { transform: 'scale(1.03, 0.97)', offset: 0.7 },
      { transform: 'scale(1)' },
    ],
    'hop-down': [
      { transform: 'scale(1)' },
      { transform: 'scale(1.06, 0.91)', offset: 0.35 },
      { transform: 'scale(0.98, 1.03)', offset: 0.7 },
      { transform: 'scale(1)' },
    ],
    'bonk-up': [
      { transform: 'translateY(0) scale(1)' },
      { transform: 'translateY(-4px) scale(1.06, 0.88)', offset: 0.35 },
      { transform: 'translateY(1px) scale(0.98, 1.03)', offset: 0.7 },
      { transform: 'translateY(0) scale(1)' },
    ],
    'bonk-down': [
      { transform: 'translateY(0) scale(1)' },
      { transform: 'translateY(4px) scale(1.06, 0.88)', offset: 0.35 },
      { transform: 'translateY(-1px) scale(0.98, 1.03)', offset: 0.7 },
      { transform: 'translateY(0) scale(1)' },
    ],
  };
  let graphemes;

  const svgEl = (tag) => (document.createElementNS
    ? document.createElementNS(SVG_NS, tag)
    : document.createElement(tag));

  const needsSpace = (prev, next) => {
    const a = [...String(prev || '')].pop() || '';
    const b = [...String(next || '')][0] || '';
    return !(CJK_CHAR.test(a) || CJK_CHAR.test(b));
  };

  function appendPlainText(span, text, cjk) {
    if (!cjk || !HAS_TCY.test(text)) {
      span.appendChild(document.createTextNode(text));
      return;
    }
    TCY_DIGITS.lastIndex = 0;
    let end = 0;
    let m;
    while ((m = TCY_DIGITS.exec(text)) !== null) {
      if (m.index > end) span.appendChild(document.createTextNode(text.slice(end, m.index)));
      const tcy = document.createElement('span');
      tcy.className = 'ytsc-tcy';
      tcy.textContent = m[1];
      span.appendChild(tcy);
      end = m.index + m[0].length;
    }
    if (end < text.length) span.appendChild(document.createTextNode(text.slice(end)));
  }

  // Keep emoji sequences intact and give only those glyphs the system emoji font.
  // In CJK captions, also wrap standalone 2-digit numbers for vertical tate-chu-yoko.
  // The outer word span still owns timing, highlighting, and line wrapping.
  function paintWord(span, text, cjk = false) {
    if (!EMOJI.test(text)) {
      if (!cjk || !HAS_TCY.test(text)) {
        span.textContent = text;
        return;
      }
      appendPlainText(span, text, true);
      return;
    }
    graphemes ||= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    let end = 0;
    for (const { segment, index } of graphemes.segment(text)) {
      if (!EMOJI.test(segment)) continue;
      if (index > end) appendPlainText(span, text.slice(end, index), cjk);
      const emoji = document.createElement('span');
      emoji.className = 'ytsc-emoji';
      emoji.textContent = segment;
      span.appendChild(emoji);
      end = index + segment.length;
    }
    if (end < text.length) appendPlainText(span, text.slice(end), cjk);
  }

  /**
   * Caption overlay rendered inside the YouTube player (frosted-block style).
   * Hides the native caption windows, paints one short chunk at a time and
   * marks the word being spoken (styling decides how subtle that is).
   * Single responsibility: DOM rendering only.
   */
  class CaptionOverlay {
    constructor() {
      this.el = null;
      this.textEl = null;
      this.guide = null;
      this.guideInner = null;
      this.guideSvg = null;
      this.guideRect = null;
      this.guideState = 'off'; // 'off' | 'pinned' | 'ready'
      this.nudgeAnims = [];
      this.chunk = null;
      this.spans = [];
      this.activeIndex = -1;
      this.hideStyle = null;
      this.resizeObserver = null;
      this.toast = null;
      this.toastTimer = 0;
      this.lift = 0; // steps up (+) or down (-) from the style's own position
      this.introPending = true; // Short's entrance glow plays once per entry/first show
      this.glass = null; // liquid glass under the Frosted panel (Safari only, liquid-glass.js)
    }

    mount() {
      this._hideNative();
      const player = document.querySelector('.html5-video-player') || document.body;
      if (getComputedStyle(player).position === 'static') {
        player.style.position = 'relative';
      }
      if (!this.el) {
        this.el = document.createElement('div');
        this.el.id = 'ytsc-overlay';
        this.el.setAttribute('aria-live', 'off');
        // Persistent text wrapper lets Short's intro glow run uninterrupted across
        // chunk updates while keeping any Short background box untouched.
        this.textEl = document.createElement('span');
        this.textEl.className = 'ytsc-text';
        this.textEl.addEventListener?.('animationend', (e) => {
          if (e.target === this.textEl && e.animationName === 'ytsc-short-glow') {
            this.el?.classList.remove('ytsc-fresh');
          }
        });
        this.el.appendChild(this.textEl);
        this._createGuide();
        // Scale text with the player (theater, fullscreen, mini player); styles.css
        // turns this into a font size using the size setting.
        this.resizeObserver = new ResizeObserver((entries) => {
          for (const entry of entries) {
            if (entry.target === this.el) continue;
            const height = `${entry.target.clientHeight}px`;
            this.el.style.setProperty('--ytsc-player-h', height);
            this.guide?.style.setProperty('--ytsc-player-h', height);
          }
          this._syncGuide();
          this.glass?.kick();
        });
        this.setLift(this.lift);
      }
      // First mount, or YouTube rebuilt the player (e.g. after a long sleep) and
      // left the overlay detached.
      if (this.el.parentNode !== player || this.guide.parentNode !== player) {
        player.appendChild(this.guide);
        player.appendChild(this.el);
        if (player.clientHeight) {
          const height = `${player.clientHeight}px`;
          this.el.style.setProperty('--ytsc-player-h', height);
          this.guide.style.setProperty('--ytsc-player-h', height);
        }
        this.resizeObserver.disconnect();
        this.resizeObserver.observe(player);
        // Observe the border box so padding changes (e.g. Short's background toggle) resize the guide.
        this.resizeObserver.observe(this.el, { box: 'border-box' });
        this._syncGuide();
      }
      this._attachGlass(player);
      if (this.toast && this.toast.parentNode !== player) player.appendChild(this.toast);
      return this.el;
    }

    /**
     * @param chunk  { text, words: [{ text, startMs }] } or null
     * @param timeMs playback time, used to highlight the active word (optional)
     */
    render(chunk, timeMs = null) {
      if (!this.el?.isConnected || !this.guide?.isConnected) this.mount();
      if (!chunk) {
        if (this.chunk) this.clear();
        return;
      }
      if (chunk !== this.chunk) this._paint(chunk);
      this.el.classList.toggle('ytsc-untimed', timeMs == null);
      if (timeMs != null) this._highlight(timeMs);
    }

    /**
     * Moves the captions up (positive) or down (negative) by whole steps, e.g. off
     * subtitles burned into the video. styles.css sizes a step from the player height.
     */
    setLift(steps, nudge = null) {
      this.lift = steps;
      if (!this.el) return;
      for (const node of [this.el, this.guide]) {
        if (!node) continue;
        if (steps) node.style.setProperty('--ytsc-lift', String(steps));
        else node.style.removeProperty('--ytsc-lift');
      }
      this._syncGuide();
      this.glass?.kick();
      if (nudge?.delta) this._nudgeGuide(nudge);
    }

    /** First downward step that reaches the shared bottom edge in styles.css. */
    getMinLift() {
      const height = this.el?.parentNode?.clientHeight;
      if (!height) return 0;
      if (this._isVerticalShodo()) {
        // Vertical Shodō centers at 50% and shifts by lift * -5% of player height.
        const room = Math.max(0, height / 2 - (this.el.offsetHeight || 0) / 2 - EDGE_INSET);
        return Math.min(0, Math.floor(-room / (LIFT_STEP_RATIO * height) + 1e-9));
      }
      const style = getComputedStyle(this.el);
      const ratio = parseFloat(style.getPropertyValue('--ytsc-bottom-ratio')) || 0;
      // Match the CSS clamp's 8px inset and 5%-of-player-height steps. Round
      // down so the last step reaches the edge; CSS clamps any overshoot.
      // Controls lift the boundary separately, never expanding the manual range.
      const steps = (EDGE_INSET - ratio * height) / (LIFT_STEP_RATIO * height);
      // Avoid an extra step when an exact boundary computes as -2.0000000000000004.
      return Math.min(0, Math.floor(steps + 1e-9));
    }

    /** Arms Short's one-shot entrance glow for the next painted caption. */
    armIntro() {
      this.introPending = true;
    }

    /** Clears any pending or running Short entrance glow (e.g. leaving Short style). */
    clearIntro() {
      this.introPending = false;
      this.el?.classList.remove('ytsc-fresh');
    }

    /**
     * Plays a pending Short entrance glow immediately when a caption is already
     * visible (e.g. switching into Short without repainting a new chunk).
     */
    flushIntro() {
      if (!this.introPending || !this.chunk || !this.el?.classList.contains('ytsc-visible')) return;
      this.introPending = false;
      this._playIntro();
    }

    /** Resets Glass lens speaker-turn history when switching videos or caption tracks. */
    resetSpeaker() {
      this.glass?.resetSpeaker?.();
    }

    clear() {
      this.chunk = null;
      this.spans = [];
      this.activeIndex = -1;
      if (this.textEl) this.textEl.textContent = '';
      if (this.el) {
        this.el.classList.remove('ytsc-visible', 'ytsc-fresh');
        delete this.el.dataset.ytscCjk;
        delete this.el.dataset.ytscSpeaker;
        delete this.el.dataset.ytscSpeakerStart;
      }
      this._setGuideState('off');
      this.glass?.kick(); // shrinks away
    }

    showToast(text, durationMs = 1600) {
      const player = this.el?.parentNode || document.querySelector('.html5-video-player');
      if (!player) return;
      if (!this.toast) {
        this.toast = document.getElementById?.('ytsc-toast') || document.createElement('div');
        this.toast.id = 'ytsc-toast';
      }
      if (this.toast.parentNode !== player) player.appendChild(this.toast);
      this.toast.textContent = text;
      this.toast.classList.add('ytsc-toast-visible');
      clearTimeout(this.toastTimer);
      this.toastTimer = setTimeout(() => {
        this.toast?.classList.remove('ytsc-toast-visible');
      }, durationMs);
    }

    destroy() {
      this.clear();
      this.resizeObserver?.disconnect();
      this.resizeObserver = null;
      clearTimeout(this.toastTimer);
      this.toastTimer = 0;
      this.toast?.remove();
      this.toast = null;
      this.glass?.destroy();
      this.glass = null;
      this.guide?.remove();
      this.guide = null;
      this.guideInner = null;
      this.guideSvg = null;
      this.guideRect = null;
      this.el?.remove();
      this.el = null;
      this.textEl = null;
      this.hideStyle?.remove();
      this.hideStyle = null;
      this.introPending = true;
    }

    /**
     * Liquid glass is only bundled in the Safari build. Elsewhere, or when it cannot
     * draw (no WebGL2, reduced transparency), the Frosted panel stays CSS.
     */
    _attachGlass(player) {
      const LiquidGlass = globalThis.YTSC?.LiquidGlass;
      if (!this.glass && LiquidGlass && !LiquidGlass.supported()) {
        document.documentElement.dataset.ytscGlass = 'off: unsupported (no WebGL2, or Reduce Transparency is on)';
      }
      if (!this.glass && LiquidGlass?.supported()) this.glass = new LiquidGlass();
      this.glass?.attach(player, this.el);
    }

    _createGuide() {
      this.guide = document.createElement('div');
      this.guide.id = 'ytsc-guide';
      this.guide.setAttribute('aria-hidden', 'true');
      this.guide.setAttribute('data-ytsc-guide', 'off');
      this.guideState = 'off';

      const inner = document.createElement('div');
      inner.className = 'ytsc-guide-inner';

      const svg = svgEl('svg');
      svg.setAttribute('class', 'ytsc-guide-svg');
      const rect = svgEl('rect');
      rect.setAttribute('class', 'ytsc-guide-border');
      svg.appendChild(rect);

      inner.appendChild(svg);
      this.guide.appendChild(inner);
      this.guideInner = inner;
      this.guideSvg = svg;
      this.guideRect = rect;
    }

    _setGuideState(state) {
      this.guideState = state;
      this.guide?.setAttribute('data-ytsc-guide', state);
      if (state !== 'ready') this._cancelNudge();
    }

    _guideShowing() {
      const player = this.el?.parentNode;
      return Boolean(player && !player.classList?.contains('ytp-autohide') && this.guideState === 'ready');
    }

    _cancelNudge() {
      for (const anim of this.nudgeAnims) anim.cancel?.();
      this.nudgeAnims = [];
    }

    _nudgeGuide({ delta, clamped = false }) {
      if (!this.guideInner?.animate || !this._guideShowing()) return;
      if (document.documentElement?.dataset?.ytscStyle === 'boring') return;
      if (globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return;
      this._cancelNudge();
      const kind = `${clamped ? 'bonk' : 'hop'}-${delta > 0 ? 'up' : 'down'}`;
      const duration = clamped ? 260 : 300;
      this.nudgeAnims.push(this.guideInner.animate(NUDGE_KEYFRAMES[kind], { duration, easing: 'ease-out' }));
      if (this.guideSvg?.animate) {
        const style = getComputedStyle(this.guide);
        const accent = style.getPropertyValue('--ytsc-guide-accent').trim() || 'var(--ytsc-guide-accent)';
        const color = style.getPropertyValue('--ytsc-guide-color').trim() || 'var(--ytsc-guide-color)';
        this.nudgeAnims.push(this.guideSvg.animate([
          { color: accent, filter: `drop-shadow(0 0 6px ${accent}) drop-shadow(0 1px 2px rgba(0, 0, 0, 0.72))` },
          { color, filter: 'drop-shadow(0 1px 2px rgba(0, 0, 0, 0.72))' },
        ], { duration: 260, easing: 'ease-out' }));
      }
    }

    _playIntro() {
      if (!this.el) return;
      this.el.classList.remove('ytsc-fresh');
      void this.el.offsetWidth;
      this.el.classList.add('ytsc-fresh');
    }

    _isVerticalShodo() {
      const ds = document.documentElement?.dataset;
      return ds?.ytscStyle === 'shodo'
        && ds?.ytscShodoDirection === 'vertical'
        && this.el?.dataset?.ytscCjk === 'true';
    }

    _paint(chunk) {
      this.chunk = chunk;
      this.activeIndex = -1;
      const text = this.textEl;
      text.textContent = '';
      const words = chunk.words?.length ? chunk.words : [{ text: chunk.text }];
      const cjk = CJK_SCRIPT.test(chunk.text || words.map((w) => w.text).join(''));
      if (cjk) this.el.dataset.ytscCjk = 'true';
      else delete this.el.dataset.ytscCjk;
      this.el.dataset.ytscSpeaker = String((chunk.speakerTurn ?? 0) % 2);
      if (words[0]?.speakerStart) this.el.dataset.ytscSpeakerStart = 'true';
      else delete this.el.dataset.ytscSpeakerStart;
      this.spans = words.map((word, i) => {
        if (i && word.lineBreak) text.appendChild(document.createElement('br'));
        else if (i && needsSpace(words[i - 1].text, word.text)) text.appendChild(document.createTextNode(' '));
        // The marker follows its surviving speech, without its own timing/highlight.
        // Wrapped in a span so Glass lens and Shodō can replace it with their own cue.
        if (word.speakerStart) {
          const marker = document.createElement('span');
          marker.className = 'ytsc-speaker';
          marker.textContent = '>> ';
          text.appendChild(marker);
        }
        const span = document.createElement('span');
        span.className = 'ytsc-word';
        paintWord(span, word.text, cjk);
        text.appendChild(span);
        return span;
      });
      this.el.classList.add('ytsc-visible');
      this.glass?.setSpeaker?.(chunk.speakerTurn ?? null, Boolean(words[0]?.speakerStart));
      this.glass?.kick(); // a new caption: the glass springs to its size
      // Short's entrance glow plays once when the style is switched to or first
      // shown. Leaving ytsc-fresh untouched on subsequent chunks lets an in-flight
      // glow finish smoothly across sentence boundaries without restarting.
      if (this.introPending && document.documentElement?.dataset?.ytscStyle === 'tiktok') {
        this.introPending = false;
        this._playIntro();
      }
      this._syncGuide();
    }

    /**
     * Sizes the resting-position guide to the current caption box and marks
     * whether showing the controls actually moves the caption up from rest
     * (it stays hidden if the caption is already pinned to the top edge).
     */
    _syncGuide() {
      if (!this.guide || !this.el) return;
      if (!this.chunk || !this.el.classList.contains('ytsc-visible')) {
        this._setGuideState('off');
        return;
      }
      if (this._isVerticalShodo()) {
        this._setGuideState('pinned');
        return;
      }
      const width = this.el.offsetWidth;
      const height = this.el.offsetHeight;
      const playerH = this.el.parentNode?.clientHeight || 0;
      if (!width || !height || !playerH) {
        this._setGuideState('off');
        return;
      }
      const style = getComputedStyle(this.el);
      const ratio = parseFloat(style.getPropertyValue('--ytsc-bottom-ratio')) || 0;
      const top = height - playerH + EDGE_INSET;
      const base = -(ratio + this.lift * LIFT_STEP_RATIO) * playerH;
      const restY = Math.max(top, Math.min(-EDGE_INSET, base));
      const controlsY = Math.max(top, Math.min(-EDGE_INSET - CONTROLS_OFFSET, base - CONTROLS_OFFSET));
      const shifted = restY - controlsY > 1;
      this.guide.style.setProperty('width', `${width}px`);
      this.guide.style.setProperty('height', `${height}px`);
      const radius = style.getPropertyValue('border-radius');
      const radiusPx = parseFloat(radius) > 0 ? parseFloat(radius) : GUIDE_FALLBACK_RADIUS;
      if (parseFloat(radius) > 0) this.guide.style.setProperty('border-radius', radius);
      else this.guide.style.removeProperty('border-radius');
      this._syncGuideFrame(width, height, radiusPx);
      this._setGuideState(shifted ? 'ready' : 'pinned');
    }

    /**
     * Shapes the SVG dotted border to the caption's exact rounded rectangle and
     * snaps pathLength to a multiple of the dot pitch so the marching dots space
     * evenly around every corner with no seam.
     */
    _syncGuideFrame(width, height, radiusPx) {
      if (!this.guideSvg || !this.guideRect) return;
      const pad = GUIDE_STROKE_INSET;
      const rw = Math.max(0, width - pad * 2);
      const rh = Math.max(0, height - pad * 2);
      const outerR = Math.min(radiusPx, width / 2, height / 2);
      const rr = Math.max(0, Math.min(outerR - pad, rw / 2, rh / 2));
      const perimeter = 2 * (rw + rh - 4 * rr) + 2 * Math.PI * rr;
      const pathLength = Math.max(GUIDE_DOT_PITCH, Math.round(perimeter / GUIDE_DOT_PITCH) * GUIDE_DOT_PITCH);
      this.guideSvg.setAttribute('viewBox', `0 0 ${width} ${height}`);
      this.guideRect.setAttribute('x', String(pad));
      this.guideRect.setAttribute('y', String(pad));
      this.guideRect.setAttribute('width', String(rw));
      this.guideRect.setAttribute('height', String(rh));
      this.guideRect.setAttribute('rx', String(rr));
      this.guideRect.setAttribute('ry', String(rr));
      this.guideRect.setAttribute('pathLength', String(pathLength));
    }

    _highlight(timeMs) {
      const words = this.chunk?.words || [];
      let index = -1;
      for (let i = 0; i < words.length; i++) {
        if (words[i].startMs <= timeMs) index = i;
        else break;
      }
      if (index === this.activeIndex) return;
      this.spans.forEach((span, i) => {
        span.classList.toggle('ytsc-active', i === index);
        span.classList.toggle('ytsc-spoken', index >= 0 && i < index);
      });
      this.activeIndex = index;
    }

    _hideNative() {
      if (!this.hideStyle) {
        this.hideStyle = document.createElement('style');
        this.hideStyle.id = 'ytsc-hide-native';
        this.hideStyle.textContent =
          '.ytp-caption-window-container{display:none!important}';
      }
      if (!this.hideStyle.isConnected) document.documentElement.appendChild(this.hideStyle);
    }
  }

  globalThis.YTSC = Object.assign(globalThis.YTSC || {}, { CaptionOverlay });
})();
