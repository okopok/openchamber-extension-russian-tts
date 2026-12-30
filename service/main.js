import http from "node:http";

const PORT = Number(process.env.OPENCHAMBER_SERVICE_PORT || 0);
const TOKEN = process.env.OPENCHAMBER_SERVICE_TOKEN || "";

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const auth = req.headers.authorization || "";
  if (!TOKEN || auth !== `Bearer ${TOKEN}`) {
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return;
  }
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (req.method === "GET" && url.pathname === "/health") {
    sendJson(res, 200, { ok: true, phase: "idle" });
    return;
  }
  sendJson(res, 404, { ok: false, error: "not-found" });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[openchamber-tts] service listening on 127.0.0.1:${server.address().port}`);
});

function shutdown() {
  server.close(() => process.exit(0));
  // Do not hang on keep-alive connections.
  setTimeout(() => process.exit(0), 1000).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
