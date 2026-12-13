const requests = new Map();

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  const tab = sender.tab?.id;
  if (tab == null || message?.type !== "caption") return;

  requests.get(tab)?.abort();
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
  }).then(response => response.ok ? response.json() : null)
    .catch(() => null)
    .then(result => {
      if (requests.get(tab) === controller) requests.delete(tab);
      respond(result?.translation || null);
    });
  return true;
});
