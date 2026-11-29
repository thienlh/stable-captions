const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/content/timedtext-tap.js'), 'utf8');

/** Runs timedtext-tap.js in a fake page whose fetch answers when the test says. */
function page() {
  const responses = [];
  const events = [];
  class FakeXhr {
    open() {}
    send() {}
    addEventListener() {}
  }
  const window = {
    fetch(url) {
      let resolve;
      const promise = new Promise((r) => { resolve = r; });
      responses.push((body) => resolve({ clone: () => ({ text: async () => body }) }));
      return promise;
    },
    dispatchEvent(event) { events.push(event.detail); },
  };
  const context = vm.createContext({
    window,
    location: { href: 'https://www.youtube.com/watch?v=abc' },
    XMLHttpRequest: FakeXhr,
    Request: class {},
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
    URL,
  });
  vm.runInContext(source, context);
  return { window, responses, events };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

test('taps carry the order the player requested them in, not the order they arrived', async () => {
  const { window, responses, events } = page();
  window.fetch('https://www.youtube.com/api/timedtext?v=abc&lang=en');
  window.fetch('https://www.youtube.com/api/timedtext?v=abc&lang=de');
  responses[1]('{"de":1}'); // German arrives first
  await settle();
  responses[0]('{"en":1}'); // the older English request finishes late
  await settle();

  assert.deepEqual(events.map((e) => [e.lang, e.order]), [['de', 2], ['en', 1]]);
  assert.equal(window.__ytscTimedtext.lang, 'de', 'the late, older response does not replace the newer one');
});

test('our own requests are not numbered or published', async () => {
  const { window, responses, events } = page();
  window.fetch('https://www.youtube.com/api/timedtext?v=abc&lang=en&fmt=json3', { ytscOwn: true });
  window.fetch('https://www.youtube.com/api/timedtext?v=abc&lang=de');
  responses[0]('{"en":1}');
  responses[1]('{"de":1}');
  await settle();
  assert.deepEqual(events.map((e) => [e.lang, e.order]), [['de', 1]]);
});
