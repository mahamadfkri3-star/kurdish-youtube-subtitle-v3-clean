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

  const ASR_ONLY = Symbol("ASR-only empty list");
  const OMITTED_ASR = Symbol("omitted ASR");

  // The UI list can omit tracks. Independently verify the video-bound inventory.
  function uniqueTrack(list, video, lang, kind, trace) {
    if (!Array.isArray(list)) return;
    let match;
    let manualCount = 0;
    for (const item of list) {
      if (typeof item?.languageCode !== "string" || !item.languageCode) return;
      if (item.languageCode.toLowerCase() !== lang.toLowerCase()) continue;
      const type = item.kind ?? "";
      if (type !== "" && type !== "asr") return;
      // Even a different kind must agree with its own identifiers.
      const expected = (type === "asr" ? "a." : ".") + lang;
      const key = JSON.stringify([video, lang, type, ""]);
      if (item.languageCode !== lang || item.translationLanguage ||
          (item.kind == null && !item.baseUrl && !item.vssId) ||
          (item.vssId && item.vssId !== expected) ||
          (item.baseUrl && identity(new URL(item.baseUrl)) !== key) ||
          (item.name && !item.baseUrl)) return;
      if (type === "") manualCount++;
      if (type !== kind) continue;
      if (match) {
        if (trace) report("ambiguous_track_identity");
        return;
      }
      match = item;
    }
    // Only a completed scan can establish omission. Invalid lists return undefined.
    if (!match && kind === "asr" && manualCount === 1) return OMITTED_ASR;
    return match;
  }

  function fallbackIdentity(player, video, track, trace) {
    const { languageCode: lang, kind } = track;
    const asrTrace = kind === "asr" ? trace : undefined;
    if (asrTrace) asrTrace.reason = "asr_fallback_invalid_selection";
    if (track.name || (kind !== "" && kind !== "asr")) return;
    if (asrTrace) asrTrace.reason = "asr_fallback_invalid_visible_list";
    const list = player.getOption("captions", "tracklist");
    const empty = kind === "asr" && Array.isArray(list) && list.length === 0;
    if (empty) {
      if (asrTrace) {
        asrTrace.empty = true;
        asrTrace.reason = "asr_fallback_invalid_selection";
      }
      if (typeof lang !== "string" || !/^en(?:-[a-z0-9]+)*$/i.test(lang) ||
          track.baseUrl != null || track.vssId != null || (track.name != null && track.name !== "") ||
          track.translationLanguage != null) return;
    }
    const visible = empty ? ASR_ONLY : uniqueTrack(list, video, lang, kind, trace);
    if (visible === undefined) return;
    if (asrTrace) asrTrace.reason = "asr_fallback_video_mismatch";
    const response = player.getPlayerResponse();
    if (response?.videoDetails?.videoId !== video) return;
    const inventory = response.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    if (asrTrace) asrTrace.reason = "asr_fallback_invalid_inventory";
    // An empty UI list provides no corroboration. Only trust a singleton inventory.
    if (empty) {
      if (!Array.isArray(inventory) || !inventory.length) return;
      if (inventory.length > 1) {
        if (asrTrace) asrTrace.reason = "asr_fallback_invalid_visible_list";
        return;
      }
      if (inventory[0]?.translationLanguage != null ||
          typeof inventory[0]?.baseUrl !== "string") return;
    }
    const full = uniqueTrack(inventory, video, lang, kind, trace);
    if (!full || full === OMITTED_ASR || (!full.baseUrl && !full.vssId)) return;
    if (empty || visible === OMITTED_ASR) {
      // With no visible ASR match, require both independent inventory identifiers.
      if (!full.baseUrl || !full.vssId) return;
      return visible;
    }
    return JSON.stringify([visible.vssId, !!visible.baseUrl, full.vssId, !!full.baseUrl]);
  }

  function current(trace) {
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
        const missing = !base && !id;
        if (missing && trace) trace.fallback = true;
        const evidence = missing && fallbackIdentity(player, video, track, trace);
        const strict = base ? identity(base) === key &&
          (!id || id === canonical || (name && id.startsWith(canonical + "."))) :
          !track.name && id === canonical;
        if ((strict || evidence) && (kind === "" || kind === "asr") && /^en(?:-[a-z0-9]+)*$/i.test(lang)) {
          if (session?.player !== player || session.media !== media ||
              session.key !== key || session.id !== id || session.evidence !== evidence) {
            reset();
            session = { player, media, key, id, evidence,
              asrFallback: !!evidence && kind === "asr", received: 0, accepted: 0 };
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
      const trace = {};
      const owner = current(trace);
      if (trace.fallback) {
        report("missing_track_identity_metadata");
        if (trace.empty && (!owner || owner.key !== key)) report("asr_only_identity_rejected");
        if (trace.reason && !owner) report(trace.reason);
        if (owner?.asrFallback && owner.key !== key) report("asr_fallback_request_mismatch");
        report(owner && owner.key === key ? "fallback_identity_accepted" : "fallback_identity_rejected");
      }
      return { key, owner: owner?.key === key ? owner : undefined };
    } catch { invalid("invalid_request_identity"); }
  }

  function matches(ticket, finalUrl) {
    report("native_response_detected");
    report("extension_timedtext_requests", 0);
    const owned = ticket.owner && ticket.owner === current({}) && ticket.key === ticket.owner.key;
    try {
      if (owned && identity(new URL(finalUrl)) === ticket.key) {
        if (ticket.owner.evidence === ASR_ONLY) report("asr_only_identity_accepted");
        else if (ticket.owner.evidence === OMITTED_ASR) report("asr_fallback_omitted_track_accepted");
        else if (ticket.owner.asrFallback) report("asr_fallback_identity_accepted");
        // Fetch clones and Blobs can finish reading out of response order.
        ticket.order = ++ticket.owner.received;
        return true;
      }
    } catch {
      if (ticket.owner?.evidence === ASR_ONLY) report("asr_only_identity_rejected");
      if (ticket.owner?.asrFallback) report("asr_fallback_response_mismatch");
      return invalid("invalid_response_identity");
    }
    if (ticket.owner?.evidence === ASR_ONLY) report("asr_only_identity_rejected");
    if (ticket.owner?.asrFallback) {
      report(owned ? "asr_fallback_response_mismatch" : "asr_fallback_session_changed");
    }
    if (ticket.owner?.evidence) report("fallback_identity_rejected");
    report("video_or_track_mismatch");
    return false;
  }

  // Only fixed event names reach diagnostics, never exceptions or response fields.
  function invalid(reason) {
    report("invalid_response");
    report(reason);
  }

  // Protobuf JSON can encode integer fields as decimal strings. Never coerce
  // blanks, fractions, signs, exponents or non-scalar values to milliseconds.
  function milliseconds(value) {
    if (typeof value === "string" && /^(?:0|[1-9][0-9]{0,15})$/.test(value)) return Number(value);
    return value;
  }

  function parse(data) {
    if (!Array.isArray(data?.events)) return invalid("invalid_events");
    if (data.events.length > MAX_CUES * 2) return invalid("event_count_limit");
    const cues = [];
    let size = 0;
    let nonText = 0;
    let blank = 0;
    let missingDuration = 0;
    for (const event of data.events) {
      if (!event || typeof event !== "object" || Array.isArray(event)) return invalid("invalid_event");
      const { segs } = event;
      if (segs === undefined) {
        nonText++; // Window definitions and other control events.
        continue;
      }
      if (!Array.isArray(segs)) return invalid("invalid_segments");
      if (segs.length > 4096) return invalid("segment_count_limit");
      let raw = "";
      for (const segment of segs) {
        if (typeof segment?.utf8 !== "string") return invalid("invalid_segment_text");
        if (raw.length + segment.utf8.length > 16384) return invalid("cue_text_limit");
        raw += segment.utf8;
      }
      const text = raw.replace(/\s+/g, " ").trim();
      if (!text) {
        blank++;
        continue;
      }
      // Bound all normalized text, including events we cannot cache.
      size += text.length;
      if (size > 1000000) return invalid("total_text_limit");

      // Only an omitted JSON field is skippable. Never infer an end from
      // another event or inherit timing from the page's object prototype.
      if (!Object.hasOwn(event, "dDurationMs")) {
        missingDuration++;
        continue;
      }
      if (!Object.hasOwn(event, "tStartMs") || event.tStartMs === undefined) return invalid("missing_start_ms");
      const startMs = milliseconds(event.tStartMs);
      const durationMs = milliseconds(event.dDurationMs);
      if (!Number.isSafeInteger(startMs) || startMs < 0) return invalid("invalid_start_ms");
      if (durationMs === undefined) return invalid("missing_duration_ms");
      if (!Number.isSafeInteger(durationMs) || durationMs < 0) return invalid("invalid_duration_ms");
      if (durationMs === 0) return invalid("zero_duration_ms");
      if (!Number.isSafeInteger(startMs + durationMs)) return invalid("cue_end_overflow");
      if (cues.length >= MAX_CUES) return invalid("cue_count_limit");
      cues.push({ startMs, durationMs, text });
    }
    if (!cues.length && !missingDuration) return invalid("no_text_cues");
    report("accepted_cue_count", cues.length);
    if (nonText) report("skipped_non_text_count", nonText);
    if (blank) report("skipped_blank_count", blank);
    if (missingDuration) report("skipped_missing_duration_count", missingDuration);
    if (!cues.length) return invalid("no_usable_cues");
    return cues.sort((a, b) => a.startMs - b.startMs);
  }

  function ingest(ticket, body) {
    const { owner, order } = ticket;
    if (owner !== current()) {
      if (owner.asrFallback) report("asr_fallback_session_changed");
      return report("video_or_track_mismatch");
    }
    if (order < owner.accepted) return report("stale_response_ignored");
    if (typeof body === "string") {
      if (body.length > MAX_BODY) return invalid("body_size_limit");
      if (!body.length) return invalid("empty_response");
      try { body = JSON.parse(body.replace(/^\uFEFF/, "")); }
      catch { return invalid("json_parse_failed"); }
    }
    const cues = parse(body);
    if (!cues) return;
    owner.accepted = order;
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

  function ingestBytes(ticket, buffer) {
    if (!(buffer instanceof ArrayBuffer)) return invalid("invalid_binary_response");
    if (buffer.byteLength > MAX_BODY) return invalid("body_size_limit");
    let text;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(buffer); }
    catch { return invalid("utf8_decode_failed"); }
    ingest(ticket, text);
  }

  const fetchPage = globalThis.fetch;
  if (fetchPage) {
    globalThis.fetch = function (input) {
      const ticket = begin(input);
      const pending = Reflect.apply(fetchPage, this, arguments);
      if (ticket) pending.then(async response => {
        if (!matches(ticket, response.url)) return;
        if (!response.ok) return invalid("http_error");
        if (Number(response.headers.get("content-length")) > MAX_BODY) return invalid("body_size_limit");
        ingest(ticket, await response.clone().text());
      }, () => invalid("fetch_failed")).catch(() => invalid("response_read_failed"));
      return pending;
    };
  }

  async function receiveXHR(xhr, ticket, event) {
    try {
      if (!matches(ticket, xhr.responseURL)) return;
      if (xhr.status !== 200) return invalid("http_error");
      if (event.loaded > MAX_BODY || Number(xhr.getResponseHeader?.("content-length")) > MAX_BODY)
        return invalid("body_size_limit");
      const type = xhr.responseType;
      if (!type || type === "text") {
        report("xhr_response_text");
        return ingest(ticket, xhr.responseText);
      }
      if (type === "json") {
        report("xhr_response_json");
        // XHR exposes null for both malformed JSON and a JSON null.
        const data = xhr.response;
        if (data == null) return invalid("xhr_json_unavailable");
        if (typeof data === "string") return invalid("invalid_events");
        return ingest(ticket, data);
      }
      if (type === "arraybuffer") {
        report("xhr_response_arraybuffer");
        return ingestBytes(ticket, xhr.response);
      }
      if (type === "blob") {
        report("xhr_response_blob");
        const blob = xhr.response;
        if (!(blob instanceof Blob)) return invalid("invalid_binary_response");
        if (blob.size > MAX_BODY) return invalid("body_size_limit");
        // Capture the completed response before yielding. ingest rechecks
        // the original session after the asynchronous read.
        return ingestBytes(ticket, await blob.arrayBuffer());
      }
      invalid("unsupported_response_type");
    } catch { invalid("response_read_failed"); }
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
        const receive = event => receiveXHR(this, ticket, event);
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
