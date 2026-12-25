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
    getResponseHeader(name) { return name === "content-length" ? state.contentLength : null; }
    send() {
      requests.push(this.responseURL);
      this.status = state.status;
      this.responseText = state.body;
      this.response = state.body;
      this.dispatchEvent(Object.assign(new Event("load"), { loaded: state.loaded }));
    }
  }
  const page = {
    URL, ArrayBuffer, Blob, TextDecoder, XMLHttpRequest: XHR, KYS_NATIVE_DIAGNOSTICS: true,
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

function sendXHR({ page, state }, type, payload) {
  const xhr = new page.XMLHttpRequest();
  xhr.open("GET", url);
  xhr.responseType = type;
  state.body = payload;
  xhr.send();
  return xhr;
}

// Synthetic JSON3 with window metadata, styling, offsets and an empty append.
const pb3 = {
  wireMagic: "pb3",
  events: [
    { id: 1, wpWinPosId: 0, wsWinStyleId: 1 },
    { ...cue, wWinId: 1, segs: [{ utf8: "secret ", pPenId: 1 }, { utf8: "phrase", tOffsetMs: 50 }] },
    { aAppend: 1, wWinId: 1, segs: [{ utf8: "\n" }] },
    { tStartMs: 0, dDurationMs: 250, segs: [{ utf8: "first" }] }
  ]
};
const pb3Text = JSON.stringify(pb3);
const bytes = text => new TextEncoder().encode(text).buffer;

for (const [type, payload] of [
  ["", pb3Text], ["text", "\uFEFF" + pb3Text], ["json", pb3],
  ["arraybuffer", bytes(pb3Text)], ["blob", new Blob([pb3Text])]
]) {
  test("native JSON3 XHR via " + (type || "default text") + " preserves response and deduplicates", async () => {
    const fixture = sparse();
    const { page, logs, count, requests } = fixture;
    const xhr = sendXHR(fixture, type, payload);
    await flush();
    assert.equal(xhr.response, payload);
    const saved = page.peek();
    assert.deepEqual(JSON.parse(JSON.stringify(saved ?? null)), [
      { startMs: 0, durationMs: 250, text: "first" },
      { startMs: 300, durationMs: 1200, text: "secret phrase" }
    ]);
    assert.equal(count("xhr_response_" + (type || "text")), 1);
    assert.equal(count("parsed_cue_count"), 1);
    assert.ok(logs.some(([, event, n]) => event === "parsed_cue_count" && n === 2));
    sendXHR(fixture, "json", pb3);
    assert.equal(page.peek(), saved);
    assert.equal(count("duplicate_response_ignored"), 1);
    assert.equal(count("invalid_response"), 0);
    assert.deepEqual(requests, [url, url]);
    assert.equal(logs.filter(([, event, n]) => event === "extension_timedtext_requests" && n === 0).length, 2);
    assert.doesNotMatch(JSON.stringify(logs), /PRIVATE|TOKEN|https|secret|phrase|sig=|pot=|wireMagic/);
  });
}

test("canonical decimal millisecond strings normalize to the same safe integer cues", async () => {
  const { page, state, count } = setup();
  state.body = JSON.stringify({ wireMagic: "pb3", events: [
    { ...cue, tStartMs: "300", dDurationMs: "1200" }
  ] });
  await page.fetch(url);
  await flush();
  assert.equal(page.peek()?.[0].startMs, 300);
  assert.equal(page.peek()[0].durationMs, 1200);
  state.body = body;
  await page.fetch(url);
  await flush();
  assert.equal(count("duplicate_response_ignored"), 1);
});

const withBadCue = fields => ({ events: [cue, { ...cue, ...fields }] });
for (const [reason, type, payload] of [
  ["unsupported_response_type", "document", pb3],
  ["xhr_json_unavailable", "json", null],
  ["json_parse_failed", "text", '{"secret":"PRIVATE"'],
  ["empty_response", "text", ""],
  ["utf8_decode_failed", "arraybuffer", Uint8Array.of(0xff).buffer],
  ["invalid_binary_response", "blob", null],
  ["invalid_events", "json", { events: "PRIVATE" }],
  ["invalid_event", "json", { events: [cue, null] }],
  ["invalid_segments", "json", withBadCue({ segs: {} })],
  ["invalid_segment_text", "json", withBadCue({ segs: [{ utf8: "secret" }, null] })],
  ["no_text_cues", "json", { events: [{ wpWinPosId: 0 }, { segs: [{ utf8: "\n" }] }] }],
  ["missing_start_ms", "json", withBadCue({ tStartMs: undefined })],
  ["missing_duration_ms", "json", withBadCue({ dDurationMs: undefined })],
  ["invalid_start_ms", "json", withBadCue({ tStartMs: "9007199254740992" })],
  ["invalid_duration_ms", "json", withBadCue({ dDurationMs: "0.3" })],
  ["zero_duration_ms", "json", withBadCue({ dDurationMs: "0" })],
  ["cue_end_overflow", "json", withBadCue({ tStartMs: Number.MAX_SAFE_INTEGER })],
  ["event_count_limit", "json", { events: Array(40001).fill({}) }],
  ["segment_count_limit", "json", withBadCue({ segs: Array(4097).fill({ utf8: "" }) })],
  ["cue_text_limit", "json", withBadCue({ segs: [{ utf8: "x".repeat(16384) }, { utf8: "x" }] })],
  ["total_text_limit", "json", { events: Array(101).fill({ ...cue, segs: [{ utf8: "x".repeat(10000) }] }) }],
  ["cue_count_limit", "json", { events: Array(20001).fill(cue) }]
]) {
  test("XHR rejection preserves prior snapshot and reports only " + reason, async () => {
    const fixture = sparse();
    const { page, logs, requests } = fixture;
    sendXHR(fixture, "json", pb3);
    const saved = page.peek();
    assert.ok(saved);
    logs.length = 0;
    sendXHR(fixture, type, payload);
    await flush();
    assert.equal(page.peek(), saved);
    assert.deepEqual(requests, [url, url]);
    const expected = ["missing_track_identity_metadata", "fallback_identity_accepted",
      "native_response_detected", "extension_timedtext_requests"];
    if (type !== "document") expected.push("xhr_response_" + type);
    expected.push("invalid_response", reason);
    assert.deepEqual(logs, expected.map(event =>
      ["[KYS native]", event, event === "extension_timedtext_requests" ? 0 : 1]));
  });
}

test("only canonical integer strings are accepted for timing", () => {
  const fixture = setup();
  const bad = [null, [], true, -1, 0.1, "", " 1", "01", "+1", "-1", "1e3", "1.0", "1\n"];
  for (const tStartMs of bad) sendXHR(fixture, "json", withBadCue({ tStartMs }));
  assert.equal(fixture.count("invalid_start_ms"), bad.length);
  assert.equal(fixture.page.peek(), undefined);
});

test("XHR enforces the body limit before parsing text, binary or pre-decoded JSON", async () => {
  const fixture = setup();
  const tooLarge = 4 * 1024 * 1024 + 1;
  sendXHR(fixture, "text", " ".repeat(tooLarge));
  sendXHR(fixture, "arraybuffer", new ArrayBuffer(tooLarge));
  sendXHR(fixture, "blob", new Blob([new ArrayBuffer(tooLarge)]));
  fixture.state.contentLength = tooLarge;
  sendXHR(fixture, "json", pb3);
  fixture.state.contentLength = null;
  fixture.state.loaded = tooLarge;
  sendXHR(fixture, "json", pb3);
  await flush();
  assert.equal(fixture.count("body_size_limit"), 5);
  assert.equal(fixture.count("invalid_response"), 5);
  assert.equal(fixture.page.peek(), undefined);
});

test("XHR read exceptions and unknown response types cannot become diagnostic values", async () => {
  const fixture = setup();
  const unreadable = new Blob([body]);
  unreadable.arrayBuffer = async () => { throw new Error(url + body); };
  sendXHR(fixture, "blob", unreadable);
  sendXHR(fixture, "PRIVATE", pb3);
  await flush();
  assert.equal(fixture.count("response_read_failed"), 1);
  assert.equal(fixture.count("unsupported_response_type"), 1);
  assert.doesNotMatch(JSON.stringify(fixture.logs), /PRIVATE|TOKEN|https|secret|phrase|sig=|pot=/);
});

for (const action of ["navigation", "seek", "track", "player"]) {
  test("delayed Blob decode rechecks ownership after " + action, async () => {
    const fixture = sparse();
    const { page, emit, replace, state, requests, count } = fixture;
    const blob = new Blob([pb3Text]);
    const pending = Promise.withResolvers();
    blob.arrayBuffer = () => pending.promise;
    sendXHR(fixture, "blob", blob);
    assert.equal(count("xhr_response_blob"), 1);
    if (action === "navigation") { emit("yt-navigate-start"); emit("yt-navigate-finish"); }
    if (action === "seek") emit("seeking");
    if (action === "track") state.track.kind = "asr";
    if (action === "player") replace();
    pending.resolve(bytes(pb3Text));
    await flush();
    assert.equal(page.peek(), undefined);
    assert.equal(count("video_or_track_mismatch"), 1);
    assert.deepEqual(requests, [url]);
  });
}

test("slow Blob cannot replace a newer valid response in the same session", async () => {
  const fixture = sparse();
  const blob = new Blob([pb3Text]);
  const pending = Promise.withResolvers();
  blob.arrayBuffer = () => pending.promise;
  sendXHR(fixture, "blob", blob);
  sendXHR(fixture, "text", body);
  const saved = fixture.page.peek();
  assert.equal(saved.length, 1);
  pending.resolve(bytes(pb3Text));
  await flush();
  assert.equal(fixture.page.peek(), saved);
  assert.equal(fixture.count("caption_track_acquired"), 1);
  assert.equal(fixture.count("stale_response_ignored"), 1);
});

const untimed = { tStartMs: 100, segs: [{ utf8: "private untimed text" }] };

test("manual English XHR keeps explicit timings and counts omitted durations separately from controls", () => {
  const fixture = sparse();
  const { page, logs, requests, count } = fixture;
  const payload = JSON.stringify({ wireMagic: "pb3", events: [
    untimed, { id: 1, wpWinPosId: 0 }, cue, { segs: [] },
    { ...untimed, tStartMs: 400, aAppend: 1, wWinId: 1 },
    { aAppend: 1, segs: [{ utf8: "\n" }] },
    { tStartMs: "0", dDurationMs: "250", segs: [{ utf8: "first" }] },
    { ...untimed, tStartMs: 2000 }
  ] });
  sendXHR(fixture, "text", payload);
  assert.deepEqual(JSON.parse(JSON.stringify(page.peek() ?? null)), [
    { startMs: 0, durationMs: 250, text: "first" },
    { startMs: 300, durationMs: 1200, text: "secret phrase" }
  ]);
  assert.deepEqual(requests, [url]);
  assert.equal(count("fallback_identity_accepted"), 1);
  assert.equal(count("invalid_response"), 0);
  assert.equal(count("caption_track_acquired"), 1);
  for (const [name, value] of Object.entries({
    extension_timedtext_requests: 0, accepted_cue_count: 2, parsed_cue_count: 2,
    skipped_missing_duration_count: 3, skipped_non_text_count: 1, skipped_blank_count: 2
  })) {
    assert.deepEqual(logs.filter(([, event]) => event === name), [["[KYS native]", name, value]]);
  }
  assert.doesNotMatch(JSON.stringify(logs), /untimed|private|token|https|secret|phrase|first|sig=|pot=/i);
});

test("only durationless text and controls reject without replacing a valid snapshot", () => {
  const fixture = sparse();
  const { page, logs, count } = fixture;
  sendXHR(fixture, "json", pb3);
  const saved = page.peek();
  assert.ok(saved);
  logs.length = 0;
  sendXHR(fixture, "json", { events: [untimed, { wpWinPosId: 0 }, untimed, { segs: [] }] });
  assert.equal(page.peek(), saved);
  assert.equal(count("invalid_response"), 1);
  assert.equal(count("no_usable_cues"), 1);
  assert.equal(count("caption_track_acquired"), 0);
  assert.ok(logs.some(([, event, n]) => event === "accepted_cue_count" && n === 0));
  assert.ok(logs.some(([, event, n]) => event === "skipped_missing_duration_count" && n === 2));
});

test("omitted duration does not affect duplicate detection across fetch and XHR", async () => {
  const fixture = sparse();
  const { state, page, count, requests } = fixture;
  state.body = JSON.stringify({ events: [cue, untimed] });
  await page.fetch(url);
  await flush();
  const saved = page.peek();
  assert.equal(saved?.length, 1);
  sendXHR(fixture, "json", { events: [cue] });
  assert.equal(page.peek(), saved);
  assert.equal(count("duplicate_response_ignored"), 1);
  assert.equal(count("caption_track_acquired"), 1);
  assert.deepEqual(requests, [url, url]);
});

test("skipped text still counts towards the aggregate text budget", () => {
  const fixture = setup();
  const long = { ...untimed, segs: [{ utf8: "x".repeat(10000) }] };
  sendXHR(fixture, "json", { events: [cue, ...Array(100).fill(long)] });
  assert.equal(fixture.count("total_text_limit"), 1);
  assert.equal(fixture.page.peek(), undefined);
});

test("a missing duration cannot mask malformed text or explicit invalid durations", () => {
  const fixture = setup();
  for (const dDurationMs of [null, -1, "", false, 0]) {
    sendXHR(fixture, "json", { events: [cue, untimed, { ...untimed, dDurationMs }] });
  }
  sendXHR(fixture, "json", { events: [cue, { ...untimed, segs: [null] }] });
  assert.equal(fixture.count("invalid_duration_ms"), 4);
  assert.equal(fixture.count("zero_duration_ms"), 1);
  assert.equal(fixture.count("invalid_segment_text"), 1);
  assert.equal(fixture.count("accepted_cue_count"), 0);
  assert.equal(fixture.page.peek(), undefined);
});

test("a cue cannot borrow timing from its prototype", () => {
  const fixture = setup();
  const inherited = Object.assign(Object.create({ dDurationMs: 999 }), untimed);
  sendXHR(fixture, "json", { events: [inherited, cue] });
  assert.equal(fixture.page.peek()?.length, 1);
  assert.equal(fixture.page.peek()[0].startMs, 300);
  assert.equal(fixture.count("skipped_missing_duration_count"), 1);
});

const asrUrl = url + "&kind=asr";

function omittedAsr() {
  const fixture = sparse();
  const { state } = fixture;
  state.track.kind = "asr";
  state.list = [{ ...state.inventory[0] }];
  state.inventory.push({ ...state.track, baseUrl: asrUrl, vssId: "a.en" });
  state.finalUrl = asrUrl;
  return fixture;
}

test("explicit ASR omitted from the manual-only list uses both inventory identifiers", async () => {
  const { page, requests, count, logs } = omittedAsr();
  await page.fetch(asrUrl);
  await flush();
  assert.equal(page.peek()?.length, 1);
  assert.equal(count("asr_fallback_omitted_track_accepted"), 1);
  assert.deepEqual(requests, [asrUrl]);
  assert.doesNotMatch(JSON.stringify(logs), /PRIVATE|TOKEN|https|secret|phrase|a\.en/);
});

for (const [reason, change, diagnostic, address = asrUrl] of [
  ["duplicate ASR", s => s.inventory.push({ ...s.inventory[1] }), "invalid_inventory"],
  ["missing URL", s => delete s.inventory[1].baseUrl, "invalid_inventory"],
  ["missing ID", s => delete s.inventory[1].vssId, "invalid_inventory"],
  ["manual URL", s => s.inventory[1].baseUrl = url, "invalid_inventory"],
  ["wrong video", s => s.response.videoDetails.videoId = "two", "video_mismatch"],
  ["empty list", s => s.list = [], "invalid_visible_list"],
  ["conflicting visible ID", s => s.list[0].vssId = "a.en", "invalid_visible_list"],
  ["invalid visible ASR", s => s.list.push({ ...s.track, baseUrl: url }), "invalid_visible_list"],
  ["manual request", () => {}, "request_mismatch", url],
  ["regional request", () => {}, "request_mismatch", asrUrl.replace("lang=en", "lang=en-US")],
  ["manual response", s => s.finalUrl = url, "response_mismatch"],
  ["translated response", s => s.finalUrl += "&tlang=en", "response_mismatch"]
]) {
  test("omitted ASR rejects " + reason, async () => {
    const { page, state, requests, logs, count } = omittedAsr();
    change(state);
    await page.fetch(address);
    await flush();
    assert.equal(page.peek(), undefined);
    assert.equal(count("asr_fallback_" + diagnostic), 1);
    assert.equal(count("asr_fallback_omitted_track_accepted"), 0);
    assert.deepEqual(requests, [address]);
    assert.doesNotMatch(JSON.stringify(logs), /PRIVATE|TOKEN|https|secret|phrase|a\.en/);
  });
}

for (const action of ["manual switch", "navigation", "inventory change", "visible ASR appears"]) {
  test("pending omitted ASR loses ownership on " + action, async () => {
    const { page, state, emit, count } = omittedAsr();
    const pending = page.fetch(asrUrl);
    if (action === "manual switch") state.track.kind = "";
    if (action === "navigation") { emit("yt-navigate-start"); emit("yt-navigate-finish"); }
    if (action === "inventory change") state.inventory.pop();
    if (action === "visible ASR appears") state.list.push({ ...state.track });
    await pending;
    await flush();
    assert.equal(page.peek(), undefined);
    assert.equal(count("asr_fallback_session_changed"), 1);
  });
}

function asrOnly() {
  const fixture = omittedAsr();
  fixture.state.list = [];
  fixture.state.inventory.shift();
  return fixture;
}

test("empty visible array and singleton English ASR inventory accept native fetch and XHR once", async () => {
  const { page, requests, count, logs } = asrOnly();
  await page.fetch(asrUrl);
  await flush();
  const saved = page.peek();
  assert.equal(saved?.length, 1);
  const xhr = new page.XMLHttpRequest();
  xhr.open("GET", asrUrl);
  xhr.send();
  assert.equal(page.peek(), saved);
  assert.equal(count("asr_only_identity_accepted"), 2);
  assert.equal(count("caption_track_acquired"), 1);
  assert.equal(count("duplicate_response_ignored"), 1);
  assert.deepEqual(requests, [asrUrl, asrUrl]);
  assert.doesNotMatch(JSON.stringify(logs), /PRIVATE|TOKEN|https|secret|phrase|a\.en/);
});

for (const [reason, change, address = asrUrl] of [
  ["duplicate", s => s.inventory.push({ ...s.inventory[0] })],
  ["missing inventory", s => delete s.response.captions],
  ["wrong video", s => s.response.videoDetails.videoId = "two"],
  ["missing ID", s => delete s.inventory[0].vssId],
  ["manual ID", s => s.inventory[0].vssId = ".en"],
  ["missing URL", s => delete s.inventory[0].baseUrl],
  ["malformed URL", s => s.inventory[0].baseUrl = "PRIVATE"],
  ["manual URL", s => s.inventory[0].baseUrl = url],
  ["translated URL", s => s.inventory[0].baseUrl += "&tlang=en"],
  ["named URL", s => s.inventory[0].baseUrl += "&name=PRIVATE"],
  ["regional selection", s => s.track.languageCode = "en-US"],
  ["missing inventory kind", s => delete s.inventory[0].kind],
  ["manual request", () => {}, url],
  ["manual response", s => s.finalUrl = url],
  ["redirected video", s => s.finalUrl = asrUrl.replace("one", "two")]
]) {
  test("ASR-only rejects " + reason, async () => {
    const { state, page, count, requests, logs } = asrOnly();
    change(state);
    await page.fetch(address);
    await flush();
    assert.equal(page.peek(), undefined);
    assert.equal(count("asr_only_identity_rejected"), 1);
    assert.equal(count("asr_only_identity_accepted"), 0);
    assert.deepEqual(requests, [address]);
    assert.doesNotMatch(JSON.stringify(logs), /PRIVATE|TOKEN|https|secret|phrase|a\.en/);
  });
}

for (const [reason, change] of Object.entries({
  "absent list": s => delete s.list,
  "array-like list": s => s.list = { length: 0 },
  "invalid entry": s => s.list = [null],
  "implicit kind": s => delete s.track.kind,
  "manual selection": s => s.track.kind = "",
  "translated selection": s => s.track.translationLanguage = { languageCode: "en" },
  "named selection": s => s.track.name = "PRIVATE"
})) {
  test("ASR-only fallback unavailable for " + reason, async () => {
    const { state, page, count } = asrOnly();
    change(state);
    await page.fetch(asrUrl);
    await flush();
    assert.equal(page.peek(), undefined);
    assert.equal(count("asr_only_identity_accepted"), 0);
  });
}

for (const action of ["navigation", "manual selection", "manual track appears", "inventory loss"]) {
  test("ASR-only drops cache and pending response on " + action, async () => {
    const { state, page, emit, count } = asrOnly();
    await page.fetch(asrUrl);
    await flush();
    assert.ok(page.peek());
    const pending = page.fetch(asrUrl);
    if (action === "navigation") { emit("yt-navigate-start"); emit("yt-navigate-finish"); }
    if (action === "manual selection") state.track.kind = "";
    if (action === "manual track appears") {
      state.list = omittedAsr().state.list;
      state.inventory.push(...state.list);
    }
    if (action === "inventory loss") state.inventory.pop();
    await pending;
    await flush();
    assert.equal(page.peek(), undefined);
    assert.equal(count("asr_only_identity_rejected"), 1);
    assert.equal(count("caption_track_acquired"), 1);
  });
}

test("ASR-only accepts the empty active name observed in Chrome", async () => {
  const { state, page, count, requests } = asrOnly();
  state.track = { languageCode: "en", kind: "asr", name: "",
    baseUrl: undefined, vssId: undefined, translationLanguage: undefined };
  await page.fetch(asrUrl);
  await flush();
  assert.equal(count("asr_fallback_invalid_selection"), 0);
  assert.equal(count("asr_only_identity_accepted"), 1);
  assert.equal(page.peek()?.length, 1);
  assert.deepEqual(requests, [asrUrl]);
});

for (const [type, name] of Object.entries({
  nonempty: "PRIVATE", whitespace: " \t ", numeric: 0, boolean: false, array: [], object: {}
})) {
  test("ASR-only rejects " + type + " active name", async () => {
    const { state, page, count } = asrOnly();
    state.track.name = name;
    await page.fetch(asrUrl);
    await flush();
    assert.equal(count("asr_fallback_invalid_selection"), 1);
    assert.equal(page.peek(), undefined);
  });
}
