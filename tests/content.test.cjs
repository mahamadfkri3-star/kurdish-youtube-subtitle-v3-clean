const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const script = fs.readFileSync(require.resolve("../extension/content.js"), "utf8");

function setup(runtime) {
  const events = {};
  let tick;
  let segments = [];
  const initialDisplays = [];

  function makePlayer() {
    return {
      children: [],
      appendChild(element) {
        initialDisplays.push(element.style.display);
        element.parentElement = this;
        this.children.push(element);
      }
    };
  }

  let player = makePlayer();
  const document = {
    addEventListener(name, handler) { events[name] = handler; },
    querySelector: selector => selector === "#movie_player" ? player : null,
    querySelectorAll: selector => selector === ".ytp-caption-segment" ? segments : [],
    getElementById: id => player.children.find(child => child.id === id),
    createElement: () => ({ style: {}, textContent: "" })
  };

  vm.runInNewContext(script, {
    chrome: { runtime },
    document,
    getComputedStyle: element => element.style,
    setInterval(callback) { tick = callback; }
  });

  return {
    initialDisplays,
    events,
    get children() { return player.children; },
    replacePlayer() { player = makePlayer(); },
    poll(...texts) {
      segments = texts.map(textContent => ({ textContent, style: {} }));
      tick();
      return document.getElementById("kys-v3-overlay");
    }
  };
}

test("overlay is hidden before insertion", () => {
  const page = setup();
  assert.equal(page.poll().style.display, "none");
  assert.deepEqual(page.initialDisplays, ["none"]);
});

test("displays normalized caption segments at bottom center", () => {
  const overlay = setup().poll(" Hello  ", "  world ");
  assert.equal(overlay.textContent, "Hello world");
  assert.equal(overlay.style.display, "block");
  assert.equal(overlay.style.left, "50%");
  assert.equal(overlay.style.transform, "translateX(-50%)");
  assert.equal(overlay.style.bottom, "12%");
});

test("updates the current caption", () => {
  const page = setup();
  page.poll("First");
  assert.equal(page.poll("Next").textContent, "Next");
});

test("clears and hides missing captions, then restores returning text", () => {
  const page = setup();
  page.poll("Hello");
  const overlay = page.poll();
  assert.equal(overlay.textContent, "");
  assert.equal(overlay.style.display, "none");
  assert.equal(page.poll("Hello").style.display, "block");
});

test("repeated polls reuse one overlay", () => {
  const page = setup();
  const overlay = page.poll("Hello");
  page.poll("Hello");
  page.poll("Next");
  page.poll();
  assert.equal(page.children.length, 1);
  assert.equal(page.children[0], overlay);
});

test("replacement player displays an unchanged caption immediately", () => {
  const page = setup();
  page.poll("Still here");
  page.replacePlayer();
  const overlay = page.poll("Still here");
  assert.equal(page.children.length, 1);
  assert.equal(overlay.textContent, "Still here");
  assert.equal(overlay.style.display, "block");
});

function connectedPage() {
  const messages = [];
  const page = setup({
    id: "test",
    sendMessage({ text }) {
      const reply = Promise.withResolvers();
      messages.push({ text, ...reply });
      return reply.promise;
    }
  });
  return { page, messages };
}

test("one message per caption, late replies ignored, RTL survives player replacement", async () => {
  const { page, messages } = connectedPage();
  const overlay = page.poll("First");
  page.poll("First");
  page.poll("Second");
  assert.deepEqual(messages.map(m => m.text), ["First", "Second"]);
  messages[1].resolve("دووەم");
  await messages[1].promise;
  messages[0].resolve("یەکەم");
  await messages[0].promise;
  assert.equal(overlay.textContent, "دووەم");
  assert.equal(overlay.dir, "rtl");
  page.replacePlayer();
  assert.equal(page.poll("Second").textContent, "دووەم");
  assert.equal(messages.length, 2);
  assert.equal(page.poll("Next").dir, "ltr");
});

test("seek, navigation and disappearance invalidate replies even for repeated text", async () => {
  for (const event of ["seeking", "yt-navigate-start", "disappear"]) {
    const { page, messages } = connectedPage();
    const overlay = page.poll("Again");
    if (event === "disappear") page.poll();
    else page.events[event]();
    assert.equal(overlay.style.display, "none");
    assert.equal(messages[1].text, "");
    if (event === "yt-navigate-start") {
      page.poll("Again");
      assert.equal(overlay.textContent, "");
      page.events["yt-navigate-finish"]();
    }
    page.poll("Again");
    messages[0].resolve("کۆن");
    await messages[0].promise;
    assert.equal(overlay.textContent, "Again");
  }
});
