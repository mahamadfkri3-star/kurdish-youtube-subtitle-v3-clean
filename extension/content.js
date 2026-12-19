function normalizeText(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .trim();
}

function getYouTubeCaption() {
  const segments = [...document.querySelectorAll(".ytp-caption-segment")];

  const text = segments
    .filter((element) => {
      const style = getComputedStyle(element);

      return (
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        Number(style.opacity || 1) > 0
      );
    })
    .map((element) => normalizeText(element.textContent))
    .filter(Boolean)
    .join(" ");

  return normalizeText(text);
}

function getPlayer() {
  return document.querySelector("#movie_player");
}

function ensureOverlay() {
  const player = getPlayer();

  if (!player) {
    return null;
  }

  let overlay = document.getElementById("kys-v3-overlay");

  if (overlay && overlay.parentElement === player) {
    return overlay;
  }

  overlay?.remove();

  overlay = document.createElement("div");
  overlay.id = "kys-v3-overlay";

  Object.assign(overlay.style, {
    display: "none",
    position: "absolute",
    left: "50%",
    bottom: "12%",
    transform: "translateX(-50%)",
    zIndex: "999999",
    maxWidth: "80%",
    background: "rgba(0, 0, 0, 0.75)",
    color: "white",
    padding: "8px 14px",
    borderRadius: "8px",
    fontSize: "28px",
    fontFamily: "Arial, sans-serif",
    textAlign: "center",
    lineHeight: "1.5",
    pointerEvents: "none"
  });

  player.appendChild(overlay);

  return overlay;
}

const EMPTY_GRACE_MS = 600;
const RETAIN_MS = 1500;
let current = "";
let translated = "";
let holdUntil = null;
let emptySince = null;
let revision = 0;
let navigating = false;
let videoIdentity;
let blockedCaption = null;
let currentPlayer;
let deadlineTimer;

// Opt in from the extension's isolated DevTools context. Never log caption data.
function diagnostic(event) {
  if (globalThis.KYS_DIAGNOSTICS === true) console.debug("[KYS]", event);
}

function now() { return performance.now(); }

function scheduleDeadline() {
  clearTimeout(deadlineTimer);
  const deadlines = [holdUntil, emptySince === null ? null : emptySince + EMPTY_GRACE_MS]
    .filter(value => value !== null);
  if (deadlines.length) {
    deadlineTimer = setTimeout(checkCaption, Math.max(0, Math.ceil(Math.min(...deadlines) - now())));
  }
}

function getVideoIdentity() {
  const href = globalThis.location?.href;
  if (!href) return "";
  const url = new URL(href);
  // Ignore timestamp, playlist and other non-video query changes.
  return url.pathname === "/watch" ? "watch:" + (url.searchParams.get("v") || "") : url.pathname;
}

function ccDisabled(player) {
  return player?.querySelector?.(".ytp-subtitles-button")?.getAttribute("aria-pressed") === "false";
}

function render(overlay) {
  if (holdUntil !== null && now() >= holdUntil) {
    translated = "";
    holdUntil = null;
  }
  const text = translated || current;
  const direction = translated ? "rtl" : "ltr";
  const display = text ? "block" : "none";
  if (overlay.dir !== direction) overlay.dir = direction;
  if (overlay.textContent !== text) overlay.textContent = text;
  if (overlay.style.display !== display) overlay.style.display = display;
}

function sendCaption(text, id) {
  let request;
  try {
    if (!globalThis.chrome?.runtime?.id) throw new Error("Worker unavailable");
    request = chrome.runtime.sendMessage({ type: "caption", text });
  } catch {
    // An invalidated extension context may throw synchronously. Clearing the
    // overlay and English fallback must still work without the worker.
    if (text && id === revision) {
      translated = "";
      holdUntil = null;
    }
    return;
  }
  request.then(result => {
    if (!text) return;
    // Recheck the live player before accepting an asynchronous reply, even
    // when a navigation, seek or CC change occurred between polling ticks.
    checkCaption();
    if (id !== revision || current !== text) {
      diagnostic("discarded_response");
      return;
    }
    translated = typeof result === "string" ? result : "";
    holdUntil = null;
    const overlay = document.getElementById("kys-v3-overlay");
    if (overlay) render(overlay);
    scheduleDeadline();
  }).catch(() => {
    if (!text) return;
    if (id !== revision) {
      diagnostic("discarded_response");
      return;
    }
    translated = "";
    holdUntil = null;
    checkCaption();
  });
}

function updateCaption(text) {
  if (current === text) return;
  // Start the retention clock only once per previously accepted translation.
  // Rapid caption changes must not extend the old translation's lifetime.
  if (translated && holdUntil === null) holdUntil = now() + RETAIN_MS;
  current = text;
  sendCaption(text, ++revision);
}

function clearCaption() {
  const hadCaption = Boolean(current);
  current = "";
  translated = "";
  holdUntil = null;
  emptySince = null;
  clearTimeout(deadlineTimer);
  const id = ++revision;
  if (hadCaption) sendCaption("", id);
  const overlay = document.getElementById("kys-v3-overlay");
  if (overlay) render(overlay);
}

// YouTube can leave the old caption DOM mounted briefly across navigation.
// Do not submit or display that text again on the same player until it changes.
function blockOldCaption() {
  if (current && currentPlayer) blockedCaption = { player: currentPlayer, text: current };
}

function checkCaption() {
  const player = getPlayer();
  const identity = getVideoIdentity();
  if (videoIdentity !== undefined && videoIdentity !== identity) {
    blockOldCaption();
    clearCaption();
  }
  videoIdentity = identity;
  const seeking = player?.querySelector?.("video")?.seeking;
  if (!player || navigating || seeking || ccDisabled(player)) {
    clearCaption();
    return;
  }
  const text = getYouTubeCaption();
  if (blockedCaption) {
    if (blockedCaption.player === player && blockedCaption.text === text) return;
    blockedCaption = null;
  }
  if (text) {
    currentPlayer = player;
    emptySince = null;
    updateCaption(text);
  } else if (current) {
    if (emptySince === null) emptySince = now();
    if (now() - emptySince >= EMPTY_GRACE_MS) clearCaption();
  }
  const overlay = ensureOverlay();
  if (overlay) render(overlay);
  scheduleDeadline();
}

document.addEventListener?.("yt-navigate-start", () => {
  navigating = true;
  blockOldCaption();
  clearCaption();
});
document.addEventListener?.("yt-navigate-finish", () => {
  navigating = false;
  clearCaption();
});
document.addEventListener?.("seeking", clearCaption, true);
globalThis.addEventListener?.("pagehide", clearCaption);
setInterval(checkCaption, 100);
