const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const script = fs.readFileSync(require.resolve("../extension/content.js"), "utf8");

function setup() {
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
    querySelector: selector => selector === "#movie_player" ? player : null,
    querySelectorAll: selector => selector === ".ytp-caption-segment" ? segments : [],
    getElementById: id => player.children.find(child => child.id === id),
    createElement: () => ({ style: {}, textContent: "" })
  };

  vm.runInNewContext(script, {
    document,
    getComputedStyle: element => element.style,
    setInterval(callback) { tick = callback; }
  });

  return {
    initialDisplays,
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
