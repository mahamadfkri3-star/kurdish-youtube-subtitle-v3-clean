const test = require("node:test");
const assert = require("node:assert/strict");
const { createTranslator } = require("../server/translator");
const { createServer } = require("../server/server");

const config = { key: "mock-only", model: "mock-model" };
function success() {
  return Response.json({ candidates: [{
    finishReason: "STOP", content: { parts: [{ text: "سڵاو" }] }
  }] });
}

function clock(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  return ms => t.mock.timers.tick(ms);
}

test("loopback health, origin checks, translation and cache with mocked Gemini", async t => {
  let calls = 0;
  const server = createServer(createTranslator({
    ...config,
    request: async (url, options) => {
      calls++;
      assert.ok(url.endsWith("/mock-model:generateContent"));
      assert.ok(!url.includes(config.key));
      assert.equal(options.headers["x-goog-api-key"], config.key);
      const body = JSON.parse(options.body);
      assert.match(body.systemInstruction.parts[0].text, /Sorani/);
      assert.equal(body.contents[0].parts[0].text, "Hello");
      return success();
    }
  }));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port;
  assert.deepEqual(await (await fetch(url + "/health")).json(), { ok: true });
  const post = origin => fetch(url + "/translate", {
    method: "POST", headers: { origin, "Content-Type": "application/json", "X-KYS": "3" },
    body: JSON.stringify({ text: "Hello" })
  });
  assert.equal((await post("https://example.org")).status, 403);
  for (let i = 0; i < 2; i++) {
    const response = await post("chrome-extension://" + "a".repeat(32));
    assert.deepEqual(await response.json(), { translation: "سڵاو" });
  }
  assert.equal(calls, 1);
});

test("only latest pending text runs, paced at default or configured interval", async t => {
  const tick = clock(t);
  for (const [rpm, interval] of [[undefined, 5000], [30, 5000], [6, 10000]]) {
    const calls = [];
    const translate = createTranslator({ ...config, rpm, request: async (_, options) => {
      calls.push(JSON.parse(options.body).contents[0].parts[0].text);
      return success();
    } });
    const first = translate("first");
    assert.equal(translate("first"), first);
    const obsolete = translate("old");
    const last = translate("latest");
    assert.equal((await obsolete).status, 409);
    await first;
    tick(interval - 1);
    assert.deepEqual(calls, ["first"]);
    tick(1);
    assert.equal((await last).status, 200);
    assert.deepEqual(calls, ["first", "latest"]);
  }
});

test("slow provider never overlaps and abandoned pending work is dropped", async t => {
  const tick = clock(t);
  const gate = Promise.withResolvers();
  let calls = 0;
  const translate = createTranslator({ ...config, request: async () => {
    calls++;
    await gate.promise;
    return success();
  } });
  const first = translate("first");
  const controller = new AbortController();
  const abandoned = translate("gone", controller.signal);
  tick(7000);
  assert.equal(calls, 1);
  controller.abort();
  assert.equal((await abandoned).status, 409);
  gate.resolve();
  await first;
  assert.equal(calls, 1);
});

test("429 honors longest cooldown, discards pending work and never auto-retries", async t => {
  const tick = clock(t);
  for (const [header, hint, wait] of [["20", "8s", 20000], ["5", "12s", 12000],
    ["date", "2s", 30000], ["", "", 60000]]) {
    let calls = 0;
    const retryAfter = header === "date" ? new Date(Date.now() + wait).toUTCString() : header;
    const translate = createTranslator({ ...config, request: async () => {
      if (++calls > 1) return success();
      return Response.json({ error: { message: config.key, details: [{ retryDelay: hint }] } },
        { status: 429, headers: { "Retry-After": retryAfter } });
    } });
    const first = translate("first");
    const pending = translate("pending");
    assert.deepEqual(await first, { status: 429, wait });
    assert.equal((await pending).status, 429);
    tick(wait - 1);
    assert.equal((await translate("blocked")).status, 429);
    tick(1);
    assert.equal(calls, 1);
    assert.equal((await translate("new")).status, 200);
  }
});

test("MV3 worker uses the fixed loopback endpoint and cancels superseded requests", async () => {
  const fs = require("node:fs");
  const vm = require("node:vm");
  const manifest = require("../extension/manifest.json");
  const worker = require.resolve("../extension/" + manifest.background.service_worker);
  let listener;
  const calls = [];
  vm.runInNewContext(fs.readFileSync(worker, "utf8"), {
    chrome: { runtime: { onMessage: { addListener(fn) { listener = fn; } } } },
    AbortController, AbortSignal,
    fetch(url, options) {
      calls.push({ url, options });
      return new Promise((resolve, reject) => {
        options.signal.addEventListener("abort", () => reject(new Error("cancelled")));
        if (calls.length === 2) resolve(Response.json({ translation: "سڵاو" }));
      });
    }
  });
  const send = text => new Promise(resolve =>
    listener({ type: "caption", text }, { tab: { id: 1 } }, resolve));
  const old = send("Old");
  const latest = send("Hello");
  assert.equal(calls[0].options.signal.aborted, true);
  assert.equal(await old, null);
  assert.equal(await latest, "سڵاو");
  assert.equal(calls[1].url, "http://127.0.0.1:8787/translate");
  assert.deepEqual(JSON.parse(calls[1].options.body), { text: "Hello" });
  assert.equal(await send(""), null);
  assert.equal(calls.length, 2);
});

test("rapid caption churn preserves pacing and caches abandoned active work", async t => {
  const tick = clock(t);
  const gate = Promise.withResolvers();
  const calls = [];
  const translate = createTranslator({ ...config, request: async (_, options) => {
    calls.push(JSON.parse(options.body).contents[0].parts[0].text);
    if (calls.length === 1) await gate.promise;
    return success();
  } });
  const firstController = new AbortController();
  const first = translate("first", firstController.signal);
  firstController.abort();
  for (let i = 0; i < 20; i++) {
    const controller = new AbortController();
    const pending = translate("fragment " + i, controller.signal);
    controller.abort();
    assert.equal((await pending).status, 409);
    tick(100);
  }
  const last = translate("latest");
  gate.resolve();
  await first;
  tick(2999);
  assert.deepEqual(calls, ["first"]);
  tick(1);
  assert.equal((await last).status, 200);
  assert.deepEqual(calls, ["first", "latest"]);
  assert.equal((await translate("first")).status, 200);
  assert.equal(calls.length, 2);
});

test("an already aborted request cannot evict valid pending work", async t => {
  const tick = clock(t);
  let calls = 0;
  const translate = createTranslator({ ...config, request: async () => { calls++; return success(); } });
  await translate("first");
  const pending = translate("valid");
  const controller = new AbortController();
  controller.abort();
  assert.equal((await translate("aborted", controller.signal)).status, 409);
  tick(5000);
  assert.equal((await pending).status, 200);
  assert.equal(calls, 2);
});

test("server diagnostics expose only fixed events and numeric timing/status fields", async t => {
  const tick = clock(t);
  const logs = [];
  t.mock.method(console, "log", (...args) => logs.push(args));
  let calls = 0;
  const translate = createTranslator({ ...config, diagnostics: true, request: async () => {
    calls++;
    if (calls === 1) return success();
    return Response.json({ error: { message: "private-provider-body" } }, { status: 429 });
  } });
  await translate("private-caption");
  await translate("private-caption");
  const controller = new AbortController();
  const cancelled = translate("private-pending", controller.signal);
  controller.abort();
  await cancelled;
  const old = translate("private-obsolete");
  const last = translate("private-latest");
  await old;
  tick(5000);
  assert.equal((await last).status, 429);
  assert.equal((await translate("private-blocked")).status, 429);
  const events = logs.map(row => row[1]);
  for (const event of ["provider_start", "provider_complete", "cache_hit", "cancelled_pending", "superseded_pending", "provider_429", "cooldown_blocked"]) {
    assert.ok(events.includes(event), event);
  }
  for (const row of logs) {
    assert.equal(row[0], "[KYS]");
    assert.ok(Object.values(row[2]).every(value => typeof value === "number" && Number.isFinite(value)));
  }
  assert.ok(!/private-|mock-only|سڵاو/.test(JSON.stringify(logs)));
  assert.equal(logs.find(row => row[1] === "provider_start" && row[2].queueWaitMs === 5000)[2].queueWaitMs, 5000);
  assert.equal(calls, 2);
  const count = logs.length;
  await createTranslator({ ...config, request: async () => success() })("private-disabled");
  assert.equal(logs.length, count);
});

test("worker diagnostics report cancellation and HTTP 429 without request content", async () => {
  const fs = require("node:fs");
  const vm = require("node:vm");
  const script = fs.readFileSync(require.resolve("../extension/background.js"), "utf8");
  let listener;
  let calls = 0;
  const logs = [];
  vm.runInNewContext(script, {
    KYS_DIAGNOSTICS: true,
    console: { debug: (...args) => logs.push(args) },
    chrome: { runtime: { onMessage: { addListener(fn) { listener = fn; } } } },
    AbortController, AbortSignal,
    fetch(_, options) {
      if (++calls === 2) return Promise.resolve(Response.json({ error: "private-body" }, { status: 429 }));
      return new Promise((resolve, reject) => options.signal.addEventListener("abort", () => reject(new Error("private-error"))));
    }
  });
  const send = text => new Promise(resolve => listener({ type: "caption", text }, { tab: { id: 1 } }, resolve));
  const first = send("private-caption");
  const last = send("private-new-caption");
  assert.equal(await first, null);
  assert.equal(await last, null);
  assert.deepEqual(JSON.parse(JSON.stringify(logs)), [["[KYS]", "cancelled_request"], ["[KYS]", "http_failure", { status: 429 }]]);
});
