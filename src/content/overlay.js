(() => {
  'use strict';

  const EMOJI = /[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u;
  // Match styles.css: 8px player-edge inset, 5%-of-player-height lift steps, 44px control clearance.
  const EDGE_INSET = 8;
  const LIFT_STEP_RATIO = 0.05;
  const CONTROLS_OFFSET = 44;
  const GUIDE_FALLBACK_RADIUS = 8;
  const GUIDE_DOT_PITCH = 8;
  const GUIDE_STROKE_INSET = 1.5;
  // Peeking translation tray (sizes in CSS px unless noted).
  const TRAY_BAR_GAP = 8; // clear air between the tray and YouTube's scrub bar
  const TRAY_SHOULDER = 14; // a tray wider than the caption steps out by at least this much per side
  const TRAY_MIN_WRAP = 12; // em: don't wrap a translation narrower than this to match a tiny caption
  const TRAY_MIN_THREE = 10; // em: the narrowest caption that a third line may be squeezed under
  const TRAY_CALM_WRAP = 18; // em: a longer line than this under a short caption becomes a third line instead
  const TRAY_LINE_RATIO = 0.055; // one-line tray's height as a share of the player's (styles.css: 0.023 × 2.38em)
  const TRAY_FONT_RATIO = 0.8; // the translation never exceeds this share of the caption's font size...
  const TRAY_FONT_LEGIBLE = 14; // ...except to stay readable under small captions,
  const TRAY_FONT_RATIO_SMALL = 0.93; // where it may come this close
  const TRAY_MAX_WIDTH_RATIO = 0.84; // of the player width, for sentences too long for two calm lines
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

  /**
   * Measures the widest rendered visual line inside `textEl` (in CSS px).
   * Walks each child element via a Range so inline-block words that wrap
   * internally (e.g. CJK in Short style) still report per-line fragments,
   * and inter-word whitespace text nodes cannot skew line bounds.
   */
  function measureLines(textEl) {
    const range = document.createRange();
    const lines = [];
    for (const child of textEl.children) {
      if (String(child.tagName).toUpperCase() === 'BR') continue;
      range.selectNodeContents(child);
      const rects = range.getClientRects();
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        if (r.width <= 0.5 || r.height <= 0.5) continue;
        const mid = (r.top + r.bottom) / 2;
        let line = null;
        for (let j = 0; j < lines.length; j++) {
          const cur = lines[j];
          const curMid = (cur.top + cur.bottom) / 2;
          if ((mid >= cur.top && mid <= cur.bottom) || (curMid >= r.top && curMid <= r.bottom)) {
            line = cur;
            break;
          }
        }
        if (!line) {
          lines.push({ top: r.top, bottom: r.bottom, left: r.left, right: r.right });
        } else {
          if (r.top < line.top) line.top = r.top;
          if (r.bottom > line.bottom) line.bottom = r.bottom;
          if (r.left < line.left) line.left = r.left;
          if (r.right > line.right) line.right = r.right;
        }
      }
    }
    let maxWidth = 0;
    for (let i = 0; i < lines.length; i++) {
      const w = lines[i].right - lines[i].left;
      if (w > maxWidth) maxWidth = w;
    }
    return { lineCount: lines.length, maxWidth };
  }

  /** How far a rounded corner of radius `r` cuts in from the side, `y` px above the edge. */
  function cornerInset(r, y) {
    if (!(r > 0) || y >= r) return 0;
    return r - Math.sqrt(r * r - (r - y) * (r - y));
  }

  // Keep emoji sequences intact and give only those glyphs the system emoji font.
  // The outer word span still owns timing, highlighting, and line wrapping.
  function paintWord(span, text) {
    if (!EMOJI.test(text)) {
      span.textContent = text;
      return;
    }
    graphemes ||= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    let end = 0;
    for (const { segment, index } of graphemes.segment(text)) {
      if (!EMOJI.test(segment)) continue;
      if (index > end) span.appendChild(document.createTextNode(text.slice(end, index)));
      const emoji = document.createElement('span');
      emoji.className = 'ytsc-emoji';
      emoji.textContent = segment;
      span.appendChild(emoji);
      end = index + segment.length;
    }
    if (end < text.length) span.appendChild(document.createTextNode(text.slice(end)));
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
      this.traySlot = null;
      this.trayText = null;
      this.tray = null; // { text, lang, peeking } | null
      this._trayLiftPx = 0;
      this._trayControls = false; // control-bar visibility the open tray was laid out for
      this.guideState = 'off'; // 'off' | 'pinned' | 'ready'
      this.nudgeAnims = [];
      this.chunk = null;
      this.spans = [];
      this.activeIndex = -1;
      this.untimed = null;
      this._guideFrameKey = '';
      this.hideStyle = null;
      this.resizeObserver = null;
      this.styleObserver = null;
      this.fittedWidth = false;
      this.wasLiquid = false;
      this.wasStrict = false;
      this.onFontsLoaded = () => {
        if (!this.chunk || !this.el?.classList.contains('ytsc-visible')) return;
        this._fitWidth();
        this._syncGuide();
        this.glass?.kick();
      };
      this.toast = null;
      this.toastTimer = 0;
      this.lift = 0; // steps up (+) or down (-) from the style's own position
      this.introPending = true; // Short's entrance glow plays once per entry/first show
      this.glass = null; // liquid glass under the Frosted panel (liquid-glass.js)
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
          let playerResized = false;
          for (const entry of entries) {
            if (entry.target === this.el) continue;
            playerResized = true;
            const height = `${entry.target.clientHeight}px`;
            this.el.style.setProperty('--ytsc-player-h', height);
            this.guide?.style.setProperty('--ytsc-player-h', height);
          }
          if (playerResized) this._fitWidth();
          this._syncGuide();
          this.glass?.kick();
        });
        if (typeof MutationObserver !== 'undefined') {
          this.styleObserver = new MutationObserver((records) => {
            const isLiquid = Boolean(this.el?.classList.contains('ytsc-liquid'));
            const liquidChanged = isLiquid !== this.wasLiquid;
            this.wasLiquid = isLiquid;
            const isStrict = this._strictClean();
            const strictChanged = isStrict !== this.wasStrict;
            this.wasStrict = isStrict;
            let htmlChanged = false;
            let kickGlass = false;
            if (Array.isArray(records)) {
              for (const r of records) {
                if (r.target !== document.documentElement) continue;
                if (r.attributeName === 'data-ytsc-clean' || r.attributeName === 'data-ytsc-clean-strict') continue;
                htmlChanged = true;
                if (r.attributeName !== 'data-ytsc-glass') kickGlass = true;
              }
            } else {
              htmlChanged = kickGlass = true;
            }
            if (!htmlChanged && !liquidChanged && !strictChanged) return;
            if (!this.chunk || !this.el?.classList.contains('ytsc-visible')) return;
            if (strictChanged) {
              const prevActive = this.activeIndex;
              this._paint(this.chunk, { repaint: true });
              if (prevActive >= 0 && this.spans[prevActive]) {
                this.activeIndex = prevActive;
                this.spans[prevActive].classList.add('ytsc-active');
              }
              return;
            }
            this._fitWidth();
            this._syncGuide();
            if (kickGlass) this.glass?.kick();
          });
          this.styleObserver.observe(document.documentElement, {
            attributes: true,
            attributeFilter: [
              'data-ytsc-size',
              'data-ytsc-style',
              'data-ytsc-clean',
              'data-ytsc-clean-strict',
              'data-ytsc-frosted-window',
              'data-ytsc-tiktok-window',
              'data-ytsc-boring-window',
              'data-ytsc-glass',
            ],
          });
          this.styleObserver.observe(this.el, {
            attributes: true,
            attributeFilter: ['class'],
          });
        }
        document.fonts?.addEventListener?.('loadingdone', this.onFontsLoaded);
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
        this._fitWidth();
        this._syncGuide();
      }
      this._attachGlass(player);
      if (this.toast && this.toast.parentNode !== player) player.appendChild(this.toast);
      return this.el;
    }

    /**
     * @param chunk  { text, words: [{ text, startMs }], sentence } or null; `sentence` marks a
     *               whole sentence shown with its translation, which gets a wider box
     * @param timeMs playback time, used to highlight the active word (optional)
     * @param tray   { text, lang, peeking } | null for the secondary peeking tray (optional)
     */
    render(chunk, timeMs = null, tray = null) {
      if (!this.el?.isConnected || !this.guide?.isConnected) this.mount();
      if (!chunk) {
        if (this.chunk) this.clear();
        return;
      }
      const changedChunk = chunk !== this.chunk;
      if (changedChunk) this._paint(chunk);
      const nextUntimed = timeMs == null;
      if (nextUntimed !== this.untimed) {
        this.untimed = nextUntimed;
        this.el.classList.toggle('ytsc-untimed', nextUntimed);
      }
      if (timeMs != null) this._highlight(timeMs);
      this._setTray(tray, changedChunk);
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
      this.untimed = null;
      this.tray = null;
      this._guideFrameKey = '';
      if (this.textEl) this.textEl.textContent = '';
      if (this.trayText) this.trayText.textContent = '';
      this._clearFittedWidth();
      this._setOverlayTrayLift(0);
      this.guide?.style.removeProperty('--ytsc-tray-rise');
      this.guide?.style.removeProperty('--ytsc-tray-lip');
      this.guide?.classList.remove('ytsc-has-tray', 'ytsc-peeking');
      if (this.el) {
        this.el.classList.remove('ytsc-visible', 'ytsc-fresh', 'ytsc-peeking', 'ytsc-sentence');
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
      this.styleObserver?.disconnect();
      this.styleObserver = null;
      this.wasLiquid = false;
      this.wasStrict = false;
      document.fonts?.removeEventListener?.('loadingdone', this.onFontsLoaded);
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
      this.traySlot = null;
      this.trayText = null;
      this.tray = null;
      this._trayLiftPx = 0;
      this._guideFrameKey = '';
      this.untimed = null;
      this.el?.remove();
      this.el = null;
      this.textEl = null;
      this.hideStyle?.remove();
      this.hideStyle = null;
      this.introPending = true;
    }

    /**
     * Liquid glass draws the Glass lens Frosted panel when WebGL2 is available.
     * When it cannot draw (no WebGL2, reduced transparency), the Frosted panel stays CSS.
     */
    _attachGlass(player) {
      const LiquidGlass = globalThis.YTSC?.LiquidGlass;
      if (!this.glass && (!LiquidGlass || !LiquidGlass.supported())) {
        const status = LiquidGlass
          ? 'off: unsupported (no WebGL2, or Reduce Transparency is on)'
          : 'off: unavailable';
        if (document.documentElement.dataset.ytscGlass !== status) {
          document.documentElement.dataset.ytscGlass = status;
        }
      }
      if (!this.glass && LiquidGlass?.supported()) {
        if (document.documentElement.dataset.ytscGlass?.startsWith('off:')) {
          delete document.documentElement.dataset.ytscGlass;
        }
        this.glass = new LiquidGlass();
      }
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

      const traySlot = document.createElement('div');
      traySlot.className = 'ytsc-tray-slot';
      const trayText = document.createElement('span');
      trayText.className = 'ytsc-tray-text';
      trayText.setAttribute('dir', 'auto');
      traySlot.appendChild(trayText);

      inner.appendChild(svg);
      inner.appendChild(traySlot);
      this.guide.appendChild(inner);
      this.guideInner = inner;
      this.guideSvg = svg;
      this.guideRect = rect;
      this.traySlot = traySlot;
      this.trayText = trayText;
    }

    _setGuideState(state) {
      this.guideState = state;
      this.guide?.setAttribute('data-ytsc-guide', state);
      if (state !== 'ready') this._cancelNudge();
    }

    _controlsVisible() {
      const player = this.el?.parentNode;
      return Boolean(player && !player.classList?.contains('ytp-autohide'));
    }

    _guideShowing() {
      if (!this.el?.parentNode || this.guideState !== 'ready') return false;
      return this._controlsVisible() || Boolean(this.tray?.peeking);
    }

    _setOverlayTrayLift(px) {
      const rounded = Math.max(0, Math.round(px));
      if (rounded === this._trayLiftPx) return;
      this._trayLiftPx = rounded;
      if (!this.el) return;
      if (rounded > 0) this.el.style.setProperty('--ytsc-tray-lift', `${rounded}px`);
      else this.el.style.removeProperty('--ytsc-tray-lift');
      this.glass?.kick();
    }

    /**
     * Updates the secondary translation shown inside the peeking tray (#ytsc-guide).
     * When hiding while controls are autohidden, keeps the previous translation
     * populated so the close fade tucks smoothly behind the descending caption.
     */
    _setTray(tray, forceSync = false) {
      const nextText = typeof tray?.text === 'string' ? tray.text : '';
      const nextLang = typeof tray?.lang === 'string' ? tray.lang : '';
      const nextPeeking = Boolean(tray?.peeking);
      const prev = this.tray;
      // The controls bring the scrub bar, so the same text needs a new layout when they slide
      // in or out. They would also reveal a closed tray again, which keeps its old text for
      // the fade: it is emptied then.
      const controls = this._controlsVisible();
      const unchanged = !forceSync && controls === this._trayControls &&
        (prev?.text || '') === nextText &&
        (prev?.lang || '') === nextLang &&
        Boolean(prev?.peeking) === nextPeeking;
      if (unchanged) return;
      this._trayControls = controls;
      this.tray = (nextText || nextPeeking)
        ? { text: nextText, lang: nextLang, peeking: nextPeeking }
        : null;
      if (this.trayText && nextText) {
        if (this.trayText.textContent !== nextText) this.trayText.textContent = nextText;
        if (nextLang) this.trayText.setAttribute('lang', nextLang);
        else this.trayText.removeAttribute?.('lang');
      }
      this.guide?.classList.toggle('ytsc-peeking', nextPeeking);
      this.el?.classList.toggle('ytsc-peeking', nextPeeking);
      this._syncGuide();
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

    _strictClean() {
      const d = document.documentElement?.dataset;
      return d?.ytscClean === 'true' && d?.ytscCleanStrict === 'true';
    }

    _paint(chunk, { repaint = false } = {}) {
      this.chunk = chunk;
      this.activeIndex = -1;
      const text = this.textEl;
      text.textContent = '';
      const hideSpeaker = this._strictClean();
      this.wasStrict = hideSpeaker;
      const words = chunk.words?.length ? chunk.words : [{ text: chunk.text }];
      this.spans = words.map((word, i) => {
        if (i && word.lineBreak) text.appendChild(document.createElement('br'));
        else if (i && !word.glue) text.appendChild(document.createTextNode(' '));
        // The marker follows its surviving speech, without its own timing/highlight.
        // Omitted in strict clean verbatim across all styles, and wrapped in a span
        // so the Glass lens can hide it and signal turns with reflected light.
        if (word.speakerStart && !hideSpeaker) {
          const marker = document.createElement('span');
          marker.className = 'ytsc-speaker';
          marker.textContent = '>> ';
          text.appendChild(marker);
        }
        const span = document.createElement('span');
        span.className = 'ytsc-word';
        paintWord(span, word.text);
        text.appendChild(span);
        return span;
      });
      this.el.classList.add('ytsc-visible');
      this.el.classList.toggle('ytsc-sentence', Boolean(chunk.sentence));
      this._fitWidth();
      if (!repaint) this.glass?.setSpeaker?.(chunk.speakerTurn ?? null, Boolean(words[0]?.speakerStart));
      this.glass?.kick(); // a new caption: the glass springs to its size
      // Short's entrance glow plays once when the style is switched to or first
      // shown. Leaving ytsc-fresh untouched on subsequent chunks lets an in-flight
      // glow finish smoothly across sentence boundaries without restarting.
      if (!repaint && this.introPending && document.documentElement?.dataset?.ytscStyle === 'tiktok') {
        this.introPending = false;
        this._playIntro();
      }
      this._syncGuide();
    }

    _clearFittedWidth() {
      if (!this.fittedWidth) return;
      this.fittedWidth = false;
      this.el?.style.removeProperty('width');
    }

    /**
     * CSS `text-wrap: balance` narrows wrapped lines without shrinking a
     * `max-content` box clamped at `max-width`, leaving wide empty side margins.
     * Shrink the box to the widest balanced line without increasing line count.
     */
    _fitWidth() {
      this._clearFittedWidth();
      if (!this.el || !this.textEl || !this.chunk || !this.el.classList.contains('ytsc-visible')) return;
      if (typeof document.createRange !== 'function'
        || typeof this.el.getBoundingClientRect !== 'function'
        || typeof this.textEl.getBoundingClientRect !== 'function') return;
      const box = this.el.getBoundingClientRect();
      const content = this.textEl.getBoundingClientRect();
      if (!box.width || !content.width) return;
      const { lineCount, maxWidth } = measureLines(this.textEl);
      if (lineCount < 2 || !maxWidth || maxWidth >= content.width - 1) return;
      const padX = Math.max(0, box.width - content.width);
      const isBorderBox = typeof getComputedStyle === 'function'
        && getComputedStyle(this.el)?.boxSizing === 'border-box';
      for (const slack of [1, 4]) {
        const target = Math.ceil(maxWidth) + slack;
        this.el.style.setProperty('width', `${isBorderBox ? target + padX : target}px`);
        this.fittedWidth = true;
        if (this.el.getBoundingClientRect().height <= box.height + 1) return;
      }
      this._clearFittedWidth();
    }

    /** Height of the scrub bar's top edge above the player's bottom, or 0 when there is none. */
    _scrubBarTop(player) {
      const bar = player?.querySelector?.('.ytp-progress-bar-container');
      if (!bar?.getBoundingClientRect || !player.getBoundingClientRect) return 0;
      const rect = bar.getBoundingClientRect();
      if (!rect.height) return 0;
      const top = player.getBoundingClientRect().bottom - rect.top;
      // Ignore a bar parked elsewhere (e.g. scrolled away with fullscreen's video grid).
      return top > 0 && top < player.clientHeight / 2 ? top : 0;
    }

    /**
     * Wraps the translation to the caption's own width, so the tray continues the pill's
     * sides. Only under a caption too short for that does it get wider.
     */
    _measureTray(player, captionFont, captionW, captionR) {
      const { guide, traySlot, trayText } = this;
      if (captionFont > 0) {
        const cap = Math.max(captionFont * TRAY_FONT_RATIO, Math.min(TRAY_FONT_LEGIBLE, captionFont * TRAY_FONT_RATIO_SMALL));
        guide.style.setProperty('--ytsc-tray-font-cap', `${cap.toFixed(2)}px`);
      }
      const padBottom = parseFloat(getComputedStyle(traySlot).getPropertyValue('padding-bottom')) || 0;
      const font = parseFloat(getComputedStyle(trayText).getPropertyValue('font-size')) || 14;
      // Side padding that keeps the last line out of the tray's corner curves.
      const padX = Math.max(font, cornerInset(captionR, padBottom) + font * 0.6);
      const max = Math.round((player.clientWidth || 640) * TRAY_MAX_WIDTH_RATIO);
      const own = Math.max(Math.floor(captionW - padX * 2), Math.round(font * TRAY_MIN_WRAP));
      const fits = (limit, lines) => {
        guide.style.setProperty('--ytsc-tray-lines', String(lines));
        guide.style.setProperty('--ytsc-tray-max', `${limit}px`);
        return !(trayText.scrollHeight > trayText.clientHeight + 1
          || trayText.scrollWidth > trayText.clientWidth + 1);
      };
      // A third line beats leaving the caption's silhouette. Where the text can't stay inside
      // it, take the narrowest tray that holds the text in two lines, or three if it is long.
      const inner = Math.floor(captionW - padX * 2);
      let low = Math.min(own, max);
      if (!fits(low, 2) && !(inner >= font * TRAY_MIN_THREE && fits(inner, 3))) {
        const calm = Math.min(max, Math.round(font * TRAY_CALM_WRAP));
        const lines = low < calm && fits(calm, 2) ? 2 : 3;
        let high = lines === 2 ? calm : max;
        while (high - low > font / 2) {
          const mid = Math.round((low + high) / 2);
          if (fits(mid, lines)) high = mid;
          else low = mid;
        }
        fits(high, lines);
      }
      // Balanced lines leave a max-content box at its max-width: use the widest line. Client
      // rects include the opening spring's scale, offsetWidth doesn't.
      let textW = trayText.offsetWidth || 0;
      if (typeof document.createRange === 'function' && textW && trayText.getBoundingClientRect) {
        const scale = trayText.getBoundingClientRect().width / textW || 1;
        const { maxWidth } = measureLines(traySlot);
        if (maxWidth) textW = Math.min(textW, Math.ceil(maxWidth / scale));
      }
      return { needed: Math.ceil(textW + padX * 2), textH: traySlot.offsetHeight || 0 };
    }

    /**
     * Sizes the resting-position guide to the current caption box and marks whether showing
     * the controls actually moves the caption up from rest (it stays hidden if the caption is
     * already pinned to the top edge). With a translation, the guide reaches up to the caption
     * and holds the text there, see _syncTray.
     */
    _syncGuide() {
      if (!this.guide || !this.el) return;
      if (!this.chunk || !this.el.classList.contains('ytsc-visible')) {
        this._setOverlayTrayLift(0);
        this._setGuideState('off');
        return;
      }
      const width = this.el.offsetWidth;
      const height = this.el.offsetHeight;
      const player = this.el.parentNode;
      const playerH = player?.clientHeight || 0;
      if (!width || !height || !playerH) {
        this._setOverlayTrayLift(0);
        this._setGuideState('off');
        return;
      }
      const trayOpen = this._controlsVisible() || Boolean(this.tray?.peeking);
      const hasTrayText = Boolean(this.tray?.text);
      // Closing: the caption comes down onto its landing outline, and the text with it. The
      // tray keeps its text and shape while it fades.
      if (!hasTrayText && !trayOpen && this.guide.classList.contains('ytsc-has-tray')) {
        this._setOverlayTrayLift(0);
        this.guide.style.removeProperty('--ytsc-tray-rise');
        this.guide.style.setProperty('--ytsc-tray-lip', '0px');
        return;
      }

      const style = getComputedStyle(this.el);
      const ratio = parseFloat(style.getPropertyValue('--ytsc-bottom-ratio')) || 0;
      const base = (ratio + this.lift * LIFT_STEP_RATIO) * playerH;
      // Height of a box's bottom edge above the player's, clamped like styles.css does.
      const restFor = (boxH) => Math.min(playerH - boxH - EDGE_INSET, Math.max(EDGE_INSET, base));
      const radius = style.getPropertyValue('border-radius');
      const radiusPx = parseFloat(radius) > 0 ? parseFloat(radius) : GUIDE_FALLBACK_RADIUS;
      const box = { width, height, radiusPx, rest: restFor(height), maxBottom: playerH - height - EDGE_INSET };

      if (hasTrayText && trayOpen) {
        this._syncTray(player, box, restFor, parseFloat(style.getPropertyValue('font-size')) || 0);
        return;
      }

      this.guide.classList.remove('ytsc-has-tray');
      this.guide.style.removeProperty('--ytsc-tray-rise');
      if (parseFloat(radius) > 0) this.guide.style.setProperty('border-radius', radius);
      else this.guide.style.removeProperty('border-radius');
      const lifted = Math.min(box.maxBottom, box.rest + CONTROLS_OFFSET);
      const shifted = lifted - box.rest > 1;
      // Held Shift+L before the translation arrived: already make room for a line of it.
      const room = Math.min(67, Math.max(33, playerH * TRAY_LINE_RATIO));
      const pending = shifted && this.tray?.peeking && !this._controlsVisible() ? room : 0;
      this._setOverlayTrayLift(pending);
      // Where a translation arriving now finds the caption, so that both move on together.
      this.guide.style.setProperty('--ytsc-tray-lip', `${this._controlsVisible() ? Math.round(lifted - box.rest) : pending}px`);
      this._setGuideBox(width, height, radiusPx);
      this._setGuideState(shifted ? 'ready' : 'pinned');
    }

    /**
     * Lays out the translation tray. The guide keeps its purpose: its lower edge never moves
     * from where the caption lands once the controls hide. It grows upwards, to behind the
     * lifted caption, and holds the text right under it, clear of YouTube's scrub bar, which
     * paints above the captions and would strike the text through. The caption rises beyond
     * its usual clearance if that needs it.
     */
    _syncTray(player, box, restFor, captionFont) {
      const { guide } = this;
      guide.classList.add('ytsc-has-tray');
      const captionR = Math.min(box.radiusPx, box.height / 2);
      const { needed, textH } = this._measureTray(player, captionFont, box.width, captionR);
      // Short without a background cradles its bare letters, with the outline kept clear of
      // them (set in styles.css).
      const cradle = getComputedStyle(guide).getPropertyValue('--ytsc-tray-join').trim() === 'cradle';
      // The caption's own width and corners. Under a caption too short for the text, the whole
      // tray is a clear step wider.
      let { width } = box;
      if (cradle || needed > width) width = Math.max(needed, width + TRAY_SHOULDER * 2);
      // How far everything reaches up behind the caption.
      const tuck = Math.max(captionR + 2, Math.min(box.height / 2, textH));

      const floor = Math.max(EDGE_INSET, this._scrubBarTop(player) + TRAY_BAR_GAP);
      const clear = Math.max(CONTROLS_OFFSET, floor + textH - box.rest, textH);
      const layout = (wanted) => {
        const lift = Math.ceil(wanted);
        const captionBottom = Math.min(box.maxBottom, box.rest + lift);
        // The landing spot, except under a caption with no room left to rise.
        const end = Math.min(box.rest, captionBottom - textH);
        return { lift, end, lip: Math.round(captionBottom - end) };
      };
      const { lift, end, lip } = layout(this._controlsVisible() ? clear : textH);
      // Always tall enough for both, so that the controls coming and going while paused only
      // slide the caption and its text (--ytsc-tray-lip); what is above it is masked out.
      const height = Math.round(Math.max(lip, layout(clear).lip) + tuck);

      this._setOverlayTrayLift(lift);
      const px = (name, value) => guide.style.setProperty(name, `${value}px`);
      px('--ytsc-tray-rise', Math.round(end - restFor(height)));
      px('--ytsc-tray-lip', lip);
      px('--ytsc-tray-tuck', tuck);
      px('--ytsc-tray-text-h', textH);
      px('--ytsc-tray-caption-w', box.width);
      px('--ytsc-tray-caption-h', box.height);
      px('--ytsc-tray-caption-r', captionR);
      px('border-radius', captionR);
      this._setGuideBox(width, height, captionR);
      this._setGuideState('ready');
    }

    _setGuideBox(width, height, radiusPx) {
      this.guide.style.setProperty('width', `${width}px`);
      this.guide.style.setProperty('height', `${height}px`);
      this._syncGuideFrame(width, height, radiusPx);
    }

    /**
     * Shapes the SVG dotted border to the caption's exact rounded rectangle and
     * snaps pathLength to a multiple of the dot pitch so the marching dots space
     * evenly around every corner with no seam.
     */
    _syncGuideFrame(width, height, radiusPx) {
      if (!this.guideSvg || !this.guideRect) return;
      const frameKey = `${width}|${height}|${radiusPx}`;
      if (frameKey === this._guideFrameKey) return;
      this._guideFrameKey = frameKey;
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
      const words = this.chunk?.words;
      if (!words || !words.length) return;
      let index = this.activeIndex;
      // O(1) fast path for sequential playback: stay on the same word or advance forward.
      if (index >= 0 && index < words.length && words[index].startMs <= timeMs) {
        if (index + 1 >= words.length || words[index + 1].startMs > timeMs) return;
        while (index + 1 < words.length && words[index + 1].startMs <= timeMs) index++;
      } else {
        index = -1;
        for (let i = 0; i < words.length; i++) {
          if (words[i].startMs <= timeMs) index = i;
          else break;
        }
      }
      if (index === this.activeIndex) return;
      this.spans[this.activeIndex]?.classList.remove('ytsc-active');
      this.spans[index]?.classList.add('ytsc-active');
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
