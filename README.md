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
