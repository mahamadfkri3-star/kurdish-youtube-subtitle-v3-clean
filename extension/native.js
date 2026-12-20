// Page world only. No message bridge to the extension or translation scheduler.
(() => {
  "use strict";
  const MAX_BODY = 4 * 1024 * 1024;
  const MAX_CUES = 20000;
  let session;
  let navigating = false;

  function report(event, count = 1) {
    if (globalThis.KYS_NATIVE_DIAGNOSTICS === true) {
      console.debug("[KYS native]", event, count);
    }
  }

  function field(params, key) {
    const values = params.getAll(key);
    if (values.length > 1) throw new Error();
    return values[0] ?? "";
  }

  function identity(url) {
    if (url.origin !== "https://www.youtube.com" || url.pathname !== "/api/timedtext") return;
    const params = url.searchParams;
    const video = field(params, "v");
    const lang = field(params, "lang");
    const kind = field(params, "kind");
    const name = field(params, "name");
    if (!video || !/^en(?:-[a-z0-9]+)*$/i.test(lang) ||
        (kind && kind !== "asr") || params.has("tlang")) return;
    return JSON.stringify([video, lang, kind, name]);
  }

  function current() {
    try {
      const player = document.querySelector("#movie_player");
      const track = player?.getOption("captions", "track");
      const video = player?.getVideoData().video_id;
      const page = new URL(location.href);
      const media = player?.querySelector("video");
      if (!navigating && media && !media.seeking && video &&
          page.pathname === "/watch" && field(page.searchParams, "v") === video &&
          player.querySelector(".ytp-subtitles-button")?.getAttribute("aria-pressed") !== "false" &&
          track?.languageCode && !track.translationLanguage) {
        const kind = track.kind ?? "";
        const lang = track.languageCode;
        const id = track.vssId;
        const canonical = (kind === "asr" ? "a." : ".") + lang;
        // Display labels can be localized. Only the URL name identifies a named track.
        const base = track.baseUrl ? new URL(track.baseUrl) : null;
        const name = base ? field(base.searchParams, "name") : "";
        const key = JSON.stringify([video, lang, kind, name]);
        const valid = base ? identity(base) === key &&
          (!id || id === canonical || (name && id.startsWith(canonical + "."))) :
          !track.name && id === canonical;
        if (valid && (kind === "" || kind === "asr") && /^en(?:-[a-z0-9]+)*$/i.test(lang)) {
          if (session?.player !== player || session.media !== media ||
              session.key !== key || session.id !== id) {
            reset();
            session = { player, media, key, id };
          }
          return session;
        }
      }
    } catch { /* Player API absent or changing. */ }
    reset();
  }

  function begin(input) {
    try {
      const raw = typeof input === "string" ? input : input?.url ?? input?.href;
      if (typeof raw !== "string" || !raw.includes("timedtext")) return;
      const url = new URL(raw, location.href);
      if (url.origin !== location.origin || url.pathname !== "/api/timedtext") return;
      const key = identity(url);
      const owner = current();
      return { key, owner: owner?.key === key ? owner : undefined };
    } catch { report("invalid_response"); }
  }

  function matches(ticket, finalUrl) {
    report("native_response_detected");
    report("extension_timedtext_requests", 0);
    if (ticket.owner && ticket.owner === current() && ticket.key === ticket.owner.key &&
        identity(new URL(finalUrl)) === ticket.key) return true;
    report("video_or_track_mismatch");
    return false;
  }

  function parse(data) {
    if (!Array.isArray(data?.events) || data.events.length > MAX_CUES * 2) return;
    const cues = [];
    let size = 0;
    for (const event of data.events) {
      const { tStartMs: startMs, dDurationMs: durationMs, segs } = event;
      if (segs === undefined) continue; // Window definitions.
      if (!Array.isArray(segs) || segs.length > 4096) return;
      let raw = "";
      for (const segment of segs) {
        if (typeof segment.utf8 !== "string") return;
        raw += segment.utf8;
        if (raw.length > 16384) return;
      }
      const text = raw.replace(/\s+/g, " ").trim();
      if (!text) continue;
      size += text.length;
      if (!Number.isSafeInteger(startMs) || startMs < 0 ||
          !Number.isSafeInteger(durationMs) || durationMs <= 0 ||
          !Number.isSafeInteger(startMs + durationMs) ||
          size > 1000000 || cues.length >= MAX_CUES) return;
      cues.push({ startMs, durationMs, text });
    }
    if (cues.length) return cues.sort((a, b) => a.startMs - b.startMs);
  }

  function ingest(owner, body) {
    if (owner !== current()) return report("video_or_track_mismatch");
    if (typeof body === "string" && body.length > MAX_BODY) return report("invalid_response");
    const cues = parse(typeof body === "string" ? JSON.parse(body) : body);
    if (!cues) return report("invalid_response");
    const cached = owner.cues;
    if (cached) {
      report("cache_hit");
      if (cached.length === cues.length && cues.every((cue, i) =>
        cue.startMs === cached[i].startMs && cue.durationMs === cached[i].durationMs &&
        cue.text === cached[i].text)) return report("duplicate_response_ignored");
    }
    owner.cues = cues;
    report("caption_track_acquired");
    report("parsed_cue_count", cues.length);
  }

  function invalid() { report("invalid_response"); }

  const fetchPage = globalThis.fetch;
  if (fetchPage) {
    globalThis.fetch = function (input) {
      const ticket = begin(input);
      const pending = Reflect.apply(fetchPage, this, arguments);
      if (ticket) pending.then(async response => {
        if (!matches(ticket, response.url)) return;
        if (!response.ok || Number(response.headers.get("content-length")) > MAX_BODY) return invalid();
        ingest(ticket.owner, await response.clone().text());
      }, invalid).catch(invalid);
      return pending;
    };
  }

  const proto = globalThis.XMLHttpRequest?.prototype;
  if (proto) {
    const open = proto.open;
    const listeners = new WeakMap();
    proto.open = function (method, url) {
      const result = Reflect.apply(open, this, arguments);
      const previous = listeners.get(this);
      if (previous) this.removeEventListener("load", previous);
      listeners.delete(this);
      const ticket = begin(url);
      if (ticket) {
        const receive = () => {
          try {
            if (!matches(ticket, this.responseURL)) return;
            if (this.status !== 200) return invalid();
            if (this.responseType === "json") ingest(ticket.owner, this.response);
            else if (!this.responseType || this.responseType === "text") ingest(ticket.owner, this.responseText);
            else invalid();
          } catch { invalid(); }
        };
        listeners.set(this, receive);
        this.addEventListener("load", receive, { once: true });
      }
      return result;
    };
  }

  function reset() {
    if (session) delete session.cues;
    session = undefined;
  }
  document.addEventListener("yt-navigate-start", () => { navigating = true; reset(); });
  document.addEventListener("yt-navigate-finish", () => { navigating = false; current(); });
  document.addEventListener("seeking", reset, true);
  addEventListener("pagehide", reset);
  setInterval(() => { if (session) current(); }, 250);
})();
