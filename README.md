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
