const http = require("node:http");
const fs = require("node:fs");
const { parseEnv } = require("node:util");
const { createTranslator } = require("./translator");

function createServer(translate) {
  return http.createServer(async (req, res) => {
    function send(status, data = {}) {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(data));
    }
    if (req.method === "GET" && req.url === "/health") return send(200, { ok: true });
    if (req.method !== "POST" || req.url !== "/translate") return send(404);
    // Reject browser forms and cross-site JavaScript. No CORS permissions.
    const origin = req.headers.origin;
    if ((origin && !/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) ||
        req.headers["content-type"] !== "application/json" ||
        req.headers["x-kys"] !== "3") return send(403);

    const controller = new AbortController();
    res.once("close", () => controller.abort());
    try {
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 4096) return send(413);
      }
      const text = JSON.parse(body)?.text;
      if (typeof text !== "string" || !text.trim() || text.length > 1000) return send(400);
      const result = await translate(text.trim(), controller.signal);
      if (res.destroyed) return;
      if (result.wait) res.setHeader("Retry-After", Math.ceil(result.wait / 1000));
      send(result.status, { translation: result.translation });
    } catch {
      if (!res.destroyed) send(400);
    }
  });
}

if (require.main === module) {
  const env = parseEnv(fs.readFileSync(__dirname + "/.env", "utf8"));
  const translate = createTranslator({
    key: env.GEMINI_API_KEY,
    model: env.GEMINI_MODEL,
    rpm: Number(env.RPM ?? 12),
    diagnostics: process.env.KYS_DIAGNOSTICS === "1"
  });
  createServer(translate).listen(8787, "127.0.0.1", () => {
    console.log("Listening on http://127.0.0.1:8787");
  });
}

module.exports = { createServer };
