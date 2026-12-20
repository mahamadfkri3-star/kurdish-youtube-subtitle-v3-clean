# Kurdish YouTube Subtitle V3

Use Node.js 24 LTS and current Chrome. No npm packages are required.
From the repository root in Windows PowerShell, run:

```powershell
if (!(Test-Path server\.env)) { Copy-Item server\.env.example server\.env }
notepad server\.env
node server\server.js
```

Save your Gemini key only in the ignored server/.env file. Use a model ID
available to your account. Keep the server window open. Visit
http://127.0.0.1:8787/health to check local availability. This does not validate
the key or model. Restart the server after configuration changes.

Load the extension folder through chrome://extensions in Developer mode.
Reload the extension and refresh existing YouTube tabs after updates.
With the server running, visible caption text is sent to Google for translation
and may incur charges. Use English CC. The extension does not detect language.
Stop the server to use English fallback only. The service is loopback-only,
not authenticated against other local programs. Do not expose it to a network.

Check RTL output on a long caption, then seek, toggle CC, and navigate to
another video. Check that old subtitles clear, the overlay stays centered,
and unchanged captions survive player replacement.

The server shares one active call, one latest pending caption, and a 500-entry
in-memory cache across tabs. RPM can be lowered from 12. Higher settings
still have a five-second minimum interval. Rapid captions may remain English.
A 429 pauses new calls for the provider delay (60 seconds if unspecified).
There are no automatic retries. Restarting clears the cache and cooldown.
The extension gives up after 25 seconds, including time waiting for a slot.

Run `node --test` for offline tests with simulated Chrome and Gemini responses.

## Phase 2.1 — subtitle stability

The last accepted Sorani translation is retained for at most 1500 ms from
observation of a changed caption while its replacement is pending. Further
caption changes do not extend that deadline. A failed replacement or expiry
falls back to the current English caption. A transient empty native caption
is tolerated for 600 ms from its first observation; it does not cancel work
unless the gap persists. Seek and navigation events clear immediately;
video URL changes and confirmed CC-off clear as soon as observed (100 ms
polling, with a fresh check before accepting a reply). A navigation can leave
old native caption DOM in the same player: the old text is suppressed until
it changes, disappears, or the player is replaced. This can also suppress an
identical first caption on a new video until the native text changes.
Deadline timers supplement polling; browser suspension or main-thread stalls
can delay rendering. The revision guard rejects superseded replies.

The worker still cancels obsolete localhost requests. The server drops
obsolete pending work, but an already-started provider call may finish and
populate the cache. No retries or additional provider request paths were
introduced. The 12 RPM maximum, single active provider call, one latest
pending job and 429 cooldown remain. Rapid captions may still be skipped or
fall back to English; display stabilization does not remove provider latency.
A brief retained translation may refer to the immediately preceding caption.

### Optional diagnostics (off by default)

Start the server from the repository root in Windows CMD:

```bat
set KYS_DIAGNOSTICS=1
node server\server.js
```

Server events include `provider_start` (queueWaitMs), `provider_complete`
(latencyMs and status), `cache_hit`, `active_join`, `superseded_pending`,
`cancelled_pending`, `client_left_active`, `provider_429` and
`cooldown_blocked` (cooldownMs). To disable, stop the server, run
`set KYS_DIAGNOSTICS=` and start it again. No .env change is required.

For extension diagnostics, use the service worker DevTools console or select
this extension's isolated content-script execution context in the YouTube
DevTools console. Enable Verbose logs and run:

```js
globalThis.KYS_DIAGNOSTICS = true
```

The worker reports `cancelled_request`, `http_failure` (numeric HTTP status)
and `request_failed_or_timed_out`. The content script reports
`discarded_response`. Set the flag to `false` to disable; it also resets when
that execution context restarts. Logs contain fixed event names and numeric
metadata only, not caption text, translations, API keys, provider response
bodies or raw exception messages.

### Controlled live validation (not part of offline tests)

After reloading the extension and refreshing YouTube, play a video with
English CC for 60–90 seconds. Observe transitions, rapid captions, natural
pauses, CC toggle, seeking, and video navigation. Compare queue wait and
provider latency separately; check that 429 cooldown is respected. Do not
raise RPM to compensate for lag. Run `node --test` before live validation.

## Phase 2.2A native acquisition

Chrome runs native.js in the YouTube page world at document start. It observes
page fetch and XMLHttpRequest traffic for same-origin /api/timedtext. It reads
a fetch clone or the completed XHR and never retries or issues a request.
The private cache has no connection to the isolated DOM translator. This
phase does not change subtitle timing or reduce provider latency.

Only desktop watch pages with a matching player video and identifiable
active English track qualify. The observer checks video, language, kind
and URL track name against the request and final response. It rejects
translated tracks and ambiguous identities. Each session owns one sorted
JSON3 snapshot (milliseconds, at most 20,000 cues and one million normalized
text characters). A changed snapshot replaces the previous one. Segments
are joined within each event. Rolling ASR events are not stitched together.
Navigation and seeking discard the snapshot. The observer rechecks the
player, media, CC state and track at response time and every 250 ms while
a session exists. A fresh native response is required after invalidation.

### Windows offline check and manual Chrome validation

From the repository root in PowerShell with Node 24, run:

```powershell
node --test tests/content.test.cjs tests/translation.test.cjs tests/native.test.cjs
git status --short --branch
```

1. Leave the translation server stopped for the acquisition check. Load
   or reload the unpacked extension folder at chrome://extensions. Refresh
   a desktop YouTube watch tab with CC initially off.
2. In DevTools select the top page context, enable Verbose console output
   and run `globalThis.KYS_NATIVE_DIAGNOSTICS = true`. This flag is separate
   from worker diagnostics. Enable it again after a full reload.
3. Filter Network by timedtext. Turn on English CC. Look for
   native_response_detected, caption_track_acquired and parsed_cue_count.
   Compare initiators with the extension disabled. The wrapper may appear
   in the stack above a YouTube caller. There should be no independent
   extension request. The zero counter describes the observer's own sends,
   not a measurement of all browser traffic. Never share URLs or HAR files.
4. Switch English tracks, try a non-English track, seek, toggle CC and
   navigate between videos. Check for rejected mismatches. Repeated
   identical payloads in one session should yield cache_hit and
   duplicate_response_ignored if YouTube sends them again. Disable logs
   with `globalThis.KYS_NATIVE_DIAGNOSTICS = false`.
5. A missing player API, early request, cached playback, unsupported
   format or absent fresh response can leave the cache empty. Only the
   existing DOM fallback then operates. With the server stopped, English
   fallback is expected. Automated tests exercise Sorani with mocks.
