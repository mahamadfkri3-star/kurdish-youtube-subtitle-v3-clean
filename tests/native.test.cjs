const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const source = fs.readFileSync(require.resolve("../extension/native.js"), "utf8");
const url = "https://www.youtube.com/api/timedtext?v=one&lang=en&fmt=json3&sig=PRIVATE&pot=TOKEN";
const cue = { tStartMs: 300, dDurationMs: 1200, segs: [{ utf8: "  secret" }, { utf8: "\n phrase  " }] };
const body = JSON.stringify({ events: [{ wpWinPosId: 0 }, cue, { segs: [{ utf8: "\n" }] }] });
const flush = () => new Promise(resolve => setImmediate(resolve));

function setup() {
  const logs = [], requests = [], events = new EventTarget();
  const state = {
    video: "one", track: { languageCode: "en", vssId: ".en", baseUrl: url },
    cc: "true", media: {}, player: {}, body, finalUrl: url, status: 200
  };
  function replace() {
    state.player = {
      getOption: (_, option) => option === "tracklist" ? state.list : state.track,
      getPlayerResponse: () => state.response,
      getVideoData: () => ({ video_id: state.video }),
      querySelector: selector => selector === "video" ? state.media : { getAttribute: () => state.cc }
    };
  }
  replace();
  class XHR extends EventTarget {
    open(method, address) { this.responseURL = address; }
    send() {
      requests.push(this.responseURL);
      this.status = state.status;
      this.responseText = state.body;
      this.response = state.body;
      this.dispatchEvent(new Event("load"));
    }
  }
  const page = {
    URL, XMLHttpRequest: XHR, KYS_NATIVE_DIAGNOSTICS: true,
    location: new URL("https://www.youtube.com/watch?v=one"),
    console: { debug: (...args) => logs.push(args) },
    setInterval: fn => { state.poll = fn; },
    document: Object.assign(events, { querySelector: () => state.player }),
    addEventListener: events.addEventListener.bind(events),
    fetch(input) {
      requests.push(input);
      const response = new Response(state.body, { status: state.status });
      Object.defineProperty(response, "url", { value: state.finalUrl });
      return state.original = Promise.resolve(response);
    }
  };
  // Inspect closure state only in this fixture. Production exposes no cache API.
  vm.runInNewContext(source.replace("let session;", "let session; globalThis.peek = () => session?.cues;"), page);
  return { page, state, requests, logs, replace, emit: name => events.dispatchEvent(new Event(name)),
    count: name => logs.filter(row => row[1] === name).length };
}

test("page fetch preserves promise, body and request count, caches normalized JSON3 once", async () => {
  const { page, state, logs, requests, count } = setup();
  const request = new Request(url);
  const pending = page.fetch(request);
  assert.equal(pending, state.original);
  assert.equal(await (await pending).text(), body);
  await flush();
  const saved = page.peek();
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), [{ startMs: 300, durationMs: 1200, text: "secret phrase" }]);
  await page.fetch(url);
  await flush();
  assert.equal(page.peek(), saved);
  assert.deepEqual(requests, [request, url]);
  for (const event of ["caption_track_acquired", "parsed_cue_count", "cache_hit", "duplicate_response_ignored"])
    assert.equal(count(event), 1);
  assert.equal(count("native_response_detected"), 2);
  assert.equal(count("extension_timedtext_requests"), 2);
  assert.ok(logs.every(([, event, n]) => n === (event === "extension_timedtext_requests" ? 0 : 1)));
  assert.doesNotMatch(JSON.stringify(logs), /PRIVATE|TOKEN|https|secret|phrase|sig=|pot=/);
});

test("XHR text and JSON, reuse and unrelated traffic never cause extra sends", () => {
  const { page, requests, state, count } = setup();
  const xhr = new page.XMLHttpRequest();
  xhr.open("GET", url);
  xhr.send();
  xhr.open("GET", url);
  xhr.responseType = "json";
  state.body = JSON.parse(body);
  xhr.send();
  xhr.open("GET", url);
  xhr.open("GET", "/other");
  xhr.send();
  assert.deepEqual(requests, [url, url, "/other"]);
  assert.equal(count("duplicate_response_ignored"), 1);
  assert.equal(count("native_response_detected"), 2);
});

test("invalid payloads, excessive cues and unsuccessful responses fail closed", async () => {
  const { state, page, count, logs } = setup();
  const cases = ["PRIVATE", "{}", JSON.stringify({ events: Array(40001).fill({}) }),
    ...[{ tStartMs: -1 }, { dDurationMs: 0 }, { segs: [{}] }, { segs: [{ utf8: "x".repeat(16385) }] }]
      .map(change => JSON.stringify({ events: [cue, { ...cue, ...change }] }))];
  for (state.body of cases) await page.fetch(url);
  state.status = 403;
  state.body = body;
  await page.fetch(url);
  await flush();
  assert.equal(page.peek(), undefined);
  assert.equal(count("invalid_response"), cases.length + 1);
  assert.doesNotMatch(JSON.stringify(logs), /PRIVATE/);
});

test("rejects ambiguous, translated, wrong video, wrong track and redirected responses", async () => {
  const { state, page, count } = setup();
  for (const address of [url + "&v=one", url + "&kind=asr", url + "&name=other",
    url + "&tlang=en", url.replace("one", "two"), url.replace("lang=en", "lang=fr")]) {
    state.finalUrl = address;
    await page.fetch(address);
  }
  state.finalUrl = url.replace("one", "two");
  await page.fetch(url);
  state.finalUrl = url;
  state.track = undefined;
  await page.fetch(url);
  await flush();
  assert.equal(page.peek(), undefined);
  assert.ok(count("video_or_track_mismatch") >= 6);
});

for (const action of ["navigation", "video", "track", "player", "media", "seek", "disable"]) {
  test(action + " clears the cache and rejects late responses", async () => {
    const { state, page, replace, emit, count } = setup();
    await page.fetch(url);
    await flush();
    assert.ok(page.peek());
    const pending = page.fetch(url);
    if (action === "navigation") { emit("yt-navigate-start"); emit("yt-navigate-finish"); }
    if (action === "video") state.video = "two";
    if (action === "track") state.track = { languageCode: "en", kind: "asr", vssId: "a.en" };
    if (action === "player") replace();
    if (action === "media") state.media = {};
    if (action === "seek") emit("seeking");
    if (action === "disable") state.cc = "false";
    state.poll();
    await pending;
    await flush();
    assert.equal(page.peek(), undefined);
    assert.equal(count("video_or_track_mismatch"), 1);
    if (action === "track") {
      state.finalUrl = url + "&kind=asr";
      await page.fetch(state.finalUrl);
      await flush();
      assert.ok(page.peek());
    }
  });
}

test("optional diagnostics default to silent and page script has no translation bridge", async () => {
  const { page, logs, requests } = setup();
  delete page.KYS_NATIVE_DIAGNOSTICS;
  await page.fetch(url);
  await flush();
  assert.ok(page.peek());
  assert.deepEqual(logs, []);
  assert.deepEqual(requests, [url]);
  assert.doesNotMatch(source, /chrome\.runtime|postMessage|\/translate|gemini/i);
});

test("localized labels do not select tracks and inconsistent IDs fail closed", async () => {
  const { state, page } = setup();
  state.track.name = { simpleText: "English" };
  state.track.vssId = ".fr";
  await page.fetch(url);
  await flush();
  assert.equal(page.peek(), undefined);
  state.track.vssId = ".en";
  await page.fetch(url);
  await flush();
  assert.ok(page.peek());
});

test("named tracks require matching URL names at request and response time", async () => {
  const { state, page } = setup();
  state.track.baseUrl = url + "&name=main";
  await page.fetch(url);
  await flush();
  assert.equal(page.peek(), undefined);
  state.finalUrl = state.track.baseUrl;
  await page.fetch(state.finalUrl);
  await flush();
  assert.ok(page.peek());
});

function sparse() {
  const fixture = setup();
  const { state } = fixture;
  state.track = { languageCode: "en", kind: "" };
  state.list = [{ ...state.track }];
  state.inventory = [{ languageCode: "en", baseUrl: url, vssId: ".en",
    name: { simpleText: "PRIVATE" } }];
  state.response = { videoDetails: { videoId: "one" },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: state.inventory } } };
  return fixture;
}

test("sparse selection uses corroborated identity with sanitized duplicate diagnostics", async () => {
  const { page, state, count, logs, requests } = sparse();
  state.inventory.push({ languageCode: "en", kind: "asr", vssId: "a.en" });
  await page.fetch(url);
  await flush();
  assert.ok(page.peek());
  await page.fetch(url);
  await flush();
  assert.deepEqual(requests, [url, url]);
  for (const event of ["missing_track_identity_metadata", "fallback_identity_accepted",
    "extension_timedtext_requests"]) assert.equal(count(event), 2);
  for (const event of ["caption_track_acquired", "parsed_cue_count", "duplicate_response_ignored"])
    assert.equal(count(event), 1);
  assert.ok(logs.every(([prefix, event, n]) => prefix === "[KYS native]" &&
    /^[a-z_]+$/.test(event) && n === (event === "extension_timedtext_requests" ? 0 : 1)));
  assert.doesNotMatch(JSON.stringify(logs), /PRIVATE|TOKEN|https|secret|phrase|sig=|pot=/);
});

for (const [reason, change] of Object.entries({
  "missing list": s => s.list = undefined,
  "missing kind": s => delete s.list[0].kind,
  "missing inventory": s => s.response = undefined,
  "weak inventory": s => s.inventory[0] = { ...s.track },
  "ambiguous visible": s => s.list.push({ ...s.track }),
  "ambiguous hidden": s => s.inventory.push({ ...s.inventory[0] }),
  "named selection": s => s.track.name = "PRIVATE",
  "named list": s => s.list[0].name = "PRIVATE",
  "named inventory": s => s.inventory[0].baseUrl += "&name=PRIVATE",
  "translated inventory": s => s.inventory[0].baseUrl += "&tlang=en",
  "translated list": s => s.list[0].translationLanguage = {},
  "wrong inventory video": s => s.response.videoDetails.videoId = "two",
  "conflicting ID": s => s.list[0].vssId = "a.en",
  "conflicting URL": s => s.inventory[0].baseUrl += "&kind=asr",
  "wrong kind": s => s.track.kind = "asr"
})) {
  test("sparse selection rejects " + reason, async () => {
    const { state, page, requests, logs, count } = sparse();
    change(state);
    const pending = page.fetch(url);
    // A valid selection at response time cannot rescue an invalid request.
    const { track, list, response } = sparse().state;
    Object.assign(state, { track, list, response });
    await pending;
    await flush();
    assert.equal(page.peek(), undefined);
    assert.equal(count("fallback_identity_rejected"), 1);
    if (reason.startsWith("ambiguous")) assert.equal(count("ambiguous_track_identity"), 1);
    assert.deepEqual(requests, [url]);
    assert.doesNotMatch(JSON.stringify(logs), /PRIVATE|TOKEN|https|secret|phrase/);
  });
}

test("sparse ASR requires explicit ASR on both request and response", async () => {
  const { state, page, count } = sparse();
  state.track.kind = state.list[0].kind = "asr";
  state.inventory[0] = { ...state.track, vssId: "a.en" };
  const asr = url + "&kind=asr";
  await page.fetch(asr);
  state.finalUrl = asr;
  for (const address of [url, asr + "&name=x", asr + "&tlang=en", asr.replace("one", "two")])
    await page.fetch(address);
  await flush();
  assert.equal(count("video_or_track_mismatch"), 5);
  assert.equal(page.peek(), undefined);
  await page.fetch(asr);
  await flush();
  assert.ok(page.peek());
});

for (const action of ["track", "inventory", "player", "navigation", "seek"]) {
  test("pending sparse response invalidated by " + action, async () => {
    const { page, state, emit, replace, count } = sparse();
    const pending = page.fetch(url);
    if (action === "track") state.track.kind = "asr";
    if (action === "inventory") state.inventory.push({ ...state.inventory[0] });
    if (action === "player") replace();
    if (action === "navigation") { emit("yt-navigate-start"); emit("yt-navigate-finish"); }
    if (action === "seek") emit("seeking");
    await pending;
    await flush();
    assert.equal(count("fallback_identity_rejected"), 1);
    assert.equal(page.peek(), undefined);
  });
}
