const requests = new Map();

function diagnostic(event, status) {
  if (globalThis.KYS_DIAGNOSTICS !== true) return;
  if (status === undefined) console.debug("[KYS]", event);
  else console.debug("[KYS]", event, { status });
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  const tab = sender.tab?.id;
  if (tab == null || message?.type !== "caption") return;

  if (requests.has(tab)) {
    diagnostic("cancelled_request");
    requests.get(tab).abort();
  }
  requests.delete(tab);
  if (!message.text) {
    respond(null);
    return;
  }

  const controller = new AbortController();
  requests.set(tab, controller);
  fetch("http://127.0.0.1:8787/translate", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-KYS": "3" },
    body: JSON.stringify({ text: message.text }),
    redirect: "error",
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(25000)])
  }).then(response => {
    if (!response.ok) diagnostic("http_failure", response.status);
    return response.ok ? response.json() : null;
  }).catch(() => {
    if (!controller.signal.aborted) diagnostic("request_failed_or_timed_out");
    return null;
  }).then(result => {
      if (requests.get(tab) === controller) requests.delete(tab);
      respond(result?.translation || null);
    });
  return true;
});
