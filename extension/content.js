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

let current = "";
let translated = "";
let revision = 0;
let navigating = false;

function render(overlay) {
  const text = translated || current;
  const direction = translated ? "rtl" : "ltr";
  const display = text ? "block" : "none";
  if (overlay.dir !== direction) overlay.dir = direction;
  if (overlay.textContent !== text) overlay.textContent = text;
  if (overlay.style.display !== display) overlay.style.display = display;
}

function updateCaption(text) {
  if (current === text) return;
  current = text;
  translated = "";
  const id = ++revision;
  if (!globalThis.chrome?.runtime?.id) return;
  chrome.runtime.sendMessage({ type: "caption", text }).then(result => {
    if (id !== revision || !result || getYouTubeCaption() !== text) return;
    translated = result;
    checkCaption();
  }).catch(() => {}); // Keep English when the worker is unavailable.
}

function checkCaption() {
  const player = getPlayer();
  const seeking = player?.querySelector?.("video")?.seeking;
  updateCaption(player && !navigating && !seeking ? getYouTubeCaption() : "");
  const overlay = player ? ensureOverlay() : document.getElementById("kys-v3-overlay");
  if (overlay) render(overlay);
}

function clearCaption() {
  updateCaption("");
  const overlay = document.getElementById("kys-v3-overlay");
  if (overlay) render(overlay);
}

document.addEventListener?.("yt-navigate-start", () => {
  navigating = true;
  clearCaption();
});
document.addEventListener?.("yt-navigate-finish", () => {
  navigating = false;
  clearCaption();
});
document.addEventListener?.("seeking", clearCaption, true);
globalThis.addEventListener?.("pagehide", clearCaption);
setInterval(checkCaption, 100);
