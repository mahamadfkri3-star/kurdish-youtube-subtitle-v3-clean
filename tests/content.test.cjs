const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const script = fs.readFileSync(require.resolve("../extension/content.js"), "utf8");

function setup(runtime, diagnostics = false) {
  const events = {};
  let tick;
  let segments = [];
  let time = 0;
  let nextTimer = 0;
  const timers = new Map();
  let cc = true;
  let seeking = false;
  const location = { href: "https://www.youtube.com/watch?v=first" };
  const initialDisplays = [];
  const logs = [];

  function makePlayer() {
    return {
      children: [],
      querySelector(selector) {
        if (selector === "video") return { seeking };
        if (selector === ".ytp-subtitles-button") return { getAttribute: () => String(cc) };
        return null;
      },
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
    KYS_DIAGNOSTICS: diagnostics,
    console: { debug: (...args) => logs.push(args) },
    document, location, URL, performance: { now: () => time },
    getComputedStyle: element => element.style,
    setInterval(callback) { tick = callback; },
    setTimeout(callback, delay) {
      const id = ++nextTimer;
      timers.set(id, { callback, due: time + delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); }
  });

  return {
    initialDisplays,
    logs,
    events,
    advance(ms, poll = true) {
      const target = time + ms;
      while (true) {
        const next = [...timers].sort((a, b) => a[1].due - b[1].due)[0];
        if (!next || next[1].due > target) break;
        time = next[1].due;
        timers.delete(next[0]);
        next[1].callback();
      }
      time = target;
      if (poll) tick();
    },
    setCC(value) { cc = value; tick(); },
    setSeeking(value) { seeking = value; if (value) events.seeking(); else tick(); },
    setVideo(id) { location.href = "https://www.youtube.com/watch?v=" + id; tick(); },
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
  page.advance(600);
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

function connectedPage(diagnostics = false) {
  const messages = [];
  const page = setup({
    id: "test",
    sendMessage({ text }) {
      const reply = Promise.withResolvers();
      messages.push({ text, ...reply });
      return reply.promise;
    }
  }, diagnostics);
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
  const replacement = page.poll("Next");
  assert.equal(replacement.dir, "rtl");
  page.advance(1500, false);
  assert.equal(replacement.dir, "ltr");
});

test("seek, navigation and disappearance invalidate replies even for repeated text", async () => {
  for (const event of ["seeking", "yt-navigate-start", "disappear"]) {
    const { page, messages } = connectedPage();
    const overlay = page.poll("Again");
    if (event === "disappear") { page.poll(); page.advance(600); }
    else page.events[event]();
    assert.equal(overlay.style.display, "none");
    assert.equal(messages[1].text, "");
    if (event === "yt-navigate-start") {
      page.poll("Again");
      assert.equal(overlay.textContent, "");
      page.events["yt-navigate-finish"]();
      page.poll(); // Old native DOM is removed before the new video captions.
    }
    page.poll("Again");
    messages[0].resolve("کۆن");
    await messages[0].promise;
    assert.equal(overlay.textContent, "Again");
  }
});

async function reply(message, translation) {
  message.resolve(translation);
  await message.promise;
}

test("transient empty captions preserve text and pending work until 600 ms", async () => {
  const { page, messages } = connectedPage();
  const overlay = page.poll("First");
  await reply(messages[0], "یەکەم");
  page.poll();
  page.advance(599);
  assert.equal(overlay.textContent, "یەکەم");
  assert.equal(messages.length, 1);
  page.poll("First");
  assert.equal(messages.length, 1);
  page.poll();
  page.advance(599);
  assert.equal(overlay.style.display, "block");
  page.advance(1, false);
  assert.equal(overlay.style.display, "none");
  assert.deepEqual(messages.map(m => m.text), ["First", ""]);
});

test("rapid changes cannot extend the previous Kurdish translation beyond 1500 ms", async () => {
  const { page, messages } = connectedPage();
  const overlay = page.poll("First");
  await reply(messages[0], "یەکەم");
  page.poll("Second");
  page.advance(700);
  page.poll("Third");
  page.advance(799);
  assert.equal(overlay.textContent, "یەکەم");
  page.advance(1, false);
  assert.equal(overlay.textContent, "Third");
  assert.equal(overlay.dir, "ltr");
  await reply(messages[1], "کۆن");
  assert.equal(overlay.textContent, "Third");
  await reply(messages[2], "سێیەم");
  assert.equal(overlay.textContent, "سێیەم");
});

test("valid replacement arrives before expiry; failed replacement falls back to English", async () => {
  const { page, messages } = connectedPage();
  const overlay = page.poll("First");
  await reply(messages[0], "یەکەم");
  page.poll("Second");
  page.advance(300);
  await reply(messages[1], "دووەم");
  assert.equal(overlay.textContent, "دووەم");
  page.poll("Third");
  await reply(messages[2], null);
  assert.equal(overlay.textContent, "Third");
  assert.equal(overlay.dir, "ltr");
});

test("CC off and seek clear immediately and invalidate old responses", async () => {
  for (const action of ["cc", "seek"]) {
    const { page, messages } = connectedPage();
    const overlay = page.poll("First");
    await reply(messages[0], "یەکەم");
    page.poll("Next");
    if (action === "cc") page.setCC(false);
    else page.setSeeking(true);
    assert.equal(overlay.style.display, "none");
    await reply(messages[1], "کۆن");
    assert.equal(overlay.style.display, "none");
    if (action === "cc") page.setCC(true);
    else page.setSeeking(false);
    assert.equal(overlay.textContent, "Next");
    assert.equal(overlay.dir, "ltr");
  }
});

test("video identity changes clear old DOM captions and discard outstanding replies", async () => {
  const { page, messages } = connectedPage();
  const overlay = page.poll("First");
  await reply(messages[0], "یەکەم");
  page.poll("Next");
  page.setVideo("second");
  assert.equal(overlay.style.display, "none");
  await reply(messages[1], "کۆن");
  assert.equal(overlay.style.display, "none");
  page.poll("New video");
  assert.equal(overlay.textContent, "New video");
  assert.equal(overlay.dir, "ltr");
});

test("a reply during a short empty gap remains usable if the caption returns", async () => {
  const { page, messages } = connectedPage();
  const overlay = page.poll("First");
  page.poll();
  page.advance(300);
  await reply(messages[0], "یەکەم");
  assert.equal(page.poll("First").textContent, "یەکەم");
  assert.equal(messages.length, 1);
  assert.equal(overlay.dir, "rtl");
});

test("discard diagnostics are opt-in and do not expose caption or translation", async () => {
  for (const enabled of [false, true]) {
    const { page, messages } = connectedPage(enabled);
    page.poll("private-caption");
    page.poll("new-caption");
    await reply(messages[0], "private-translation");
    assert.deepEqual(page.logs, enabled ? [["[KYS]", "discarded_response"]] : []);
  }
});

test("URL timestamp changes do not clear captions and replacement player on new video is accepted", async () => {
  const { page, messages } = connectedPage();
  page.poll("Same words");
  await reply(messages[0], "هەمان وشە");
  page.setVideo("first&t=120");
  assert.equal(page.poll("Same words").textContent, "هەمان وشە");
  assert.equal(messages.length, 1);
  page.replacePlayer();
  page.setVideo("second");
  assert.equal(page.poll("Same words").textContent, "Same words");
  assert.deepEqual(messages.map(m => m.text), ["Same words", "", "Same words"]);
});

test("synchronous worker failure keeps English fallback and does not prevent clearing", () => {
  const page = setup({ id: "test", sendMessage() { throw new Error("worker unavailable"); } });
  const overlay = page.poll("English");
  assert.equal(overlay.textContent, "English");
  page.setCC(false);
  assert.equal(overlay.style.display, "none");
});
