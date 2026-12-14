(() => {
  'use strict';

  /**
   * Mirrors popup settings and the learned caption language onto <html>, remembers
   * the latest manual language choice locally, registers the bundled font, and handles
   * the shortcuts that change settings (=/+ and - size, w window, h word
   * highlight, Shift+C clean verbatim, Alt/Option+C style).
   * (`c` stays YouTube's: the overlay follows the player's CC toggle. Shift+L
   * is handled by main.js, which owns caption tracks and the player API, and so is
   * Shift+K/J, a caption position that lasts for one video and is never stored.)
   * Runs in the ISOLATED world (the only place with the extension APIs); the
   * page-world overlay needs no code for this, styles.css keys off the attributes.
   * Single responsibility: extension-owned state/resources -> DOM.
   */
  const api = globalThis.browser ?? globalThis.chrome;
  if (window !== window.top && /^\/embed\/[\w-]+\/?$/.test(location.pathname)) {
    // The popup can reach this player even when it can't read the enclosing tab's URL.
    api.runtime.onMessage.addListener((message, sender, reply) => {
      if (message?.type === 'ytsc:has-embedded-video') reply(true);
    });

    // The landing page supplies its origin to the iframe API. Hand captions to
    // the real player even when the extension's master switch is off.
    const demoOrigin = 'https://stable.monster';
    if (new URLSearchParams(location.search).get('origin') === demoOrigin) {
      window.parent.postMessage('ytsc:player-present', demoOrigin);
    }
  }
  const store = api.storage.sync ?? api.storage.local; // Safari may lack sync
  const preferenceStore = api.storage.local; // behavior never leaves this browser
  const LANGUAGE_HISTORY = 'captionLanguageHistory';
  const Preference = globalThis.YTSC.CaptionLanguagePreference;
  let languageHistory = [];

  const applyLearnedLanguage = () => {
    const learned = Preference.preferred(languageHistory);
    if (learned) document.documentElement.dataset.ytscLearnedLanguage = learned;
    else delete document.documentElement.dataset.ytscLearnedLanguage;
  };

  let historyReady = preferenceStore.get({ [LANGUAGE_HISTORY]: [] })
    .then((raw) => {
      languageHistory = Preference.clean(raw?.[LANGUAGE_HISTORY]);
      applyLearnedLanguage();
    })
    .catch(() => {});

  // The page world dispatches on document: that node is shared across worlds,
  // and a JSON string crosses where a detail object does not (notably Firefox).
  // No video ID is included.
  document.addEventListener('ytsc:manual-caption-language', (e) => {
    let language = '';
    try { language = JSON.parse(e.detail).language; } catch { return; }
    historyReady = historyReady.then(async () => {
      languageHistory = Preference.record(languageHistory, language);
      applyLearnedLanguage();
      await preferenceStore.set({ [LANGUAGE_HISTORY]: languageHistory });
    }).catch(() => {});
  });

  const font = document.createElement('style');
  font.id = 'ytsc-font';
  font.textContent = `@font-face {
    font-family: "YTSC Inter";
    src: url("${api.runtime.getURL('fonts/InterVariable.woff2')}") format("woff2");
    font-weight: 100 900;
    font-display: swap;
  }`;
  document.documentElement.appendChild(font);

  // Loaded only when the Shodō style is selected, so other styles pay no font memory.
  let shodoFont = null;
  const ensureShodoFont = () => {
    if (shodoFont) return;
    shodoFont = document.createElement('style');
    shodoFont.id = 'ytsc-shodo-font';
    shodoFont.textContent = `@font-face {
      font-family: "YTSC Shodo";
      src: url("${api.runtime.getURL('fonts/YujiSyuku-jp.woff2')}") format("woff2");
      font-weight: 400;
      font-display: swap;
    }`;
    document.documentElement.appendChild(shodoFont);
  };

  // styles.css is also listed in the manifest, but Safari sometimes stops applying
  // manifest CSS (until a full restart) while the scripts keep running: the overlay
  // then renders unstyled, behind the video. A page stylesheet doesn't depend on that.
  // Safari can load it through a <link> to safari-web-extension://. Chrome cannot:
  // a <link href="chrome-extension://…"> is a page subresource in same-origin mode,
  // so the frame refuses it ("Unsafe attempt to load URL chrome-extension://…/styles.css
  // from frame with URL https://www.youtube.com/…. Domains, protocols and ports must
  // match."). Fetch from this isolated world and inline the text instead.
  const stylesUrl = api.runtime.getURL('src/content/styles.css');
  if (stylesUrl.startsWith('safari-')) {
    const link = document.createElement('link');
    link.id = 'ytsc-styles';
    link.rel = 'stylesheet';
    link.href = stylesUrl;
    document.documentElement.appendChild(link);
  } else {
    const styles = document.createElement('style');
    styles.id = 'ytsc-styles';
    document.documentElement.appendChild(styles);
    fetch(stylesUrl)
      .then((response) => (response.ok ? response.text() : Promise.reject(response.status)))
      .then((css) => { styles.textContent = css; })
      .catch(() => {});
  }

  const {
    DEFAULTS, SIZES, SIZE_LABELS, WINDOWS, STYLES, STYLE_LABELS, windowLabel, sizeMigration, highlightSetting,
    festiveActive, hasLens, windowLevels,
  } = globalThis.YTSC.Settings;
  const lens = hasLens(api.runtime.getManifest?.()); // the Glass lens panel (Safari's build)
  const ATTRS = {
    enabled: 'ytscEnabled',
    style: 'ytscStyle',
    size: 'ytscSize',
    clean: 'ytscClean',
    cleanStrict: 'ytscCleanStrict',
    highlight: 'ytscHighlight',
    boringHighlight: 'ytscBoringHighlight',
    frostedWindow: 'ytscFrostedWindow',
    tiktokWindow: 'ytscTiktokWindow',
    boringWindow: 'ytscBoringWindow',
    shodoWindow: 'ytscShodoWindow',
    tiktokColor: 'ytscTiktokColor',
    shodoHighlight: 'ytscShodoHighlight',
    shodoDirection: 'ytscShodoDirection',
    festive: 'ytscFestive',
  };
  const current = { ...DEFAULTS };
  const apply = (settings) => {
    for (const [key, attr] of Object.entries(ATTRS)) {
      if (!(key in settings)) continue;
      current[key] = settings[key] ?? DEFAULTS[key];
      if (key === 'festive') {
        if (festiveActive(current[key])) {
          if (document.documentElement.dataset[attr] !== 'true') {
            document.documentElement.dataset[attr] = 'true';
          }
        } else if (attr in document.documentElement.dataset) {
          delete document.documentElement.dataset[attr];
        }
      } else {
        const next = String(current[key]);
        if (document.documentElement.dataset[attr] !== next) {
          document.documentElement.dataset[attr] = next;
        }
      }
    }
    if (current.style === 'shodo') ensureShodoFont();
  };

  // Every look setting starts at its default. The master switch does not: until it
  // is read, main.js waits, so a viewer who switched off never sees our captions flash.
  const { enabled, ...looks } = DEFAULTS;
  apply(looks);
  // Promise form works in both Chrome (MV3) and Safari. A size saved on the old
  // ladder is moved first, so it keeps looking the same.
  store.get(['size', 'sizeLadder'])
    .then((raw) => { const patch = sizeMigration(raw); return patch && store.set(patch); })
    .catch(() => {})
    .then(() => store.get(DEFAULTS))
    .then(apply, () => apply({ enabled })); // storage failed: on, as before the switch existed
  api.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync' && area !== 'local') return;
    if (area === 'local' && changes[LANGUAGE_HISTORY]) {
      languageHistory = Preference.clean(changes[LANGUAGE_HISTORY].newValue);
      applyLearnedLanguage();
    }
    const changed = {};
    for (const key of Object.keys(ATTRS)) if (changes[key]) changed[key] = changes[key].newValue;
    apply(changed);
  });

  // ---- Keyboard shortcuts (mirror YouTube's caption keys) ----

  const SIZE_KEYS = { '=': 1, '+': 1, '-': -1 };

  const isTyping = (el) =>
    el instanceof Element &&
    (el.isContentEditable || Boolean(el.closest('input, textarea, select, [contenteditable]')));

  const captionsShowing = () => {
    if (!document.getElementById('ytsc-overlay')) return false;
    const cc = document.querySelector('.ytp-subtitles-button, .ytmClosedCaptioningButtonButton');
    return !cc || cc.getAttribute('aria-pressed') !== 'false';
  };

  // document is shared with the MAIN world; overlay.js owns #ytsc-toast so both
  // worlds share one element and one timer. A JSON string crosses where an object does not (Firefox).
  const toast = (text) => {
    document.dispatchEvent(new CustomEvent('ytsc:toast', {
      detail: JSON.stringify({ text, durationMs: 1200 }),
    }));
  };

  const setting = (key, value, message) => {
    apply({ [key]: value });
    store.set({ [key]: value }).catch(() => {});
    toast(message);
  };

  // Capture phase at window runs before YouTube's own handlers, so while our
  // captions are showing, these keys drive ours instead of the hidden native ones.
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.ctrlKey || e.metaKey || e.repeat) return;
      // Alt/Option+C: match the physical key, since Option+C types "ç" on a Mac.
      const styleKey = e.altKey && !e.shiftKey && e.code === 'KeyC';
      if (e.altKey && !styleKey) return;
      const delta = !e.altKey && SIZE_KEYS[e.key];
      const cleanKey = !e.altKey && e.key === 'C' && e.shiftKey;
      const windowKey = !e.altKey && e.key === 'w' && !e.shiftKey;
      const highlightKey = !e.altKey && e.key === 'h' && !e.shiftKey;
      if (!delta && !cleanKey && !windowKey && !highlightKey && !styleKey) return;
      if (!current.enabled) return; // switched off in the popup: the keys stay YouTube's
      if (isTyping(e.target) || !captionsShowing()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (styleKey) {
        const next = STYLES[(STYLES.indexOf(current.style) + 1) % STYLES.length];
        setting('style', next, `Style: ${STYLE_LABELS[next]}`);
        return;
      }
      if (cleanKey) {
        const on = !current.clean;
        const message = !on ? 'Clean captions: off'
          : current.cleanStrict ? 'Clean captions: strict (hides fillers, false starts and sound tags)'
            : 'Clean captions: on (hides fillers and false starts)';
        setting('clean', on, message);
        return;
      }
      if (highlightKey) {
        const key = highlightSetting(current.style);
        const on = !current[key];
        setting(key, on, on ? 'Word highlight: on' : 'Word highlight: off');
        return;
      }
      if (windowKey) { // cycles like YouTube's own window-opacity key (wraps around)
        const w = WINDOWS[current.style] || WINDOWS.frosted;
        const list = windowLevels(current.style, lens);
        const next = list[(list.indexOf(current[w.key]) + 1) % list.length];
        setting(w.key, next, `${w.label}: ${windowLabel(next)}`);
        return;
      }
      const index = Math.max(0, SIZES.indexOf(current.size));
      const next = SIZES[Math.min(SIZES.length - 1, Math.max(0, index + delta))];
      setting('size', next, `Caption size: ${SIZE_LABELS[next]}`);
    },
    true
  );
})();
