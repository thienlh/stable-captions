(() => {
  'use strict';

  /**
   * Captures the caption payload YouTube's own player downloads.
   * Our own timedtext fetch is often gated (empty body without a `pot`
   * token); the player's request is signed, so we reuse its response.
   * Runs at document_start in the MAIN world, before the player boots.
   * Single responsibility: observe timedtext responses, publish them.
   */
  // Only useful in the page's own JS world (a browser ignoring "world": "MAIN"
  // would run us as an isolated content script, where patching fetch does nothing).
  if ((globalThis.browser ?? globalThis.chrome)?.runtime?.id) return;
  if (window.__ytscTapInstalled) return;
  window.__ytscTapInstalled = true;

  const isTimedtext = (url) => /\/api\/timedtext/.test(String(url || ''));
  const onVideoPage = () => {
    try {
      const p = new URL(location.href).pathname;
      return p === '/watch' || /^\/embed\/[\w-]+\/?$/.test(p);
    } catch {
      return true;
    }
  };

  // Responses can finish out of order. Numbering requests when they start lets
  // the controller tell an older, slow response from the viewer's latest choice.
  let requests = 0;

  const publish = (url, body, order) => {
    if (typeof body !== 'string' || !body.trim()) return;
    let videoId = null;
    let lang = null;
    try {
      const u = new URL(url, location.href);
      videoId = u.searchParams.get('v');
      lang = u.searchParams.get('tlang') || u.searchParams.get('lang');
    } catch { /* keep nulls */ }
    const entry = { url: String(url), body, videoId, lang, order, at: Date.now() };
    // The global is what a later load() picks up: never an older request's response.
    if (!(window.__ytscTimedtext?.order > order)) window.__ytscTimedtext = entry;
    window.dispatchEvent(new CustomEvent('ytsc:timedtext', { detail: entry }));
  };

  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const promise = origFetch.apply(this, arguments);
    const url = input instanceof Request ? input.url : String(input);
    if (isTimedtext(url) && !init?.ytscOwn && onVideoPage()) {
      const order = ++requests;
      promise
        .then((res) => res.clone().text())
        .then((body) => publish(url, body, order))
        .catch(() => {});
    }
    return promise;
  };

  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__ytscUrl = url;
    return origOpen.apply(this, arguments);
  };

  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function () {
    if (isTimedtext(this.__ytscUrl) && onVideoPage()) {
      const order = ++requests;
      this.addEventListener('load', () => {
        try {
          const t = this.responseType;
          const body =
            t === '' || t === 'text'
              ? this.responseText
              : t === 'json' && this.response
                ? JSON.stringify(this.response)
                : null;
          publish(this.responseURL || this.__ytscUrl, body, order);
        } catch { /* ignore */ }
      }, { once: true });
    }
    return origSend.apply(this, arguments);
  };
})();
