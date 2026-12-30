import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const serviceEntry = path.join(root, "service", "main.js");

const FAKE_PYTHON = `#!/usr/bin/env python3
import json, os
from http.server import BaseHTTPRequestHandler, HTTPServer

class H(BaseHTTPRequestHandler):
    def _send(self, code, body, ctype="application/json"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            return self._send(200, json.dumps({"ok": True, "model_loaded": False}).encode())
        self._send(404, json.dumps({"error": "not found"}).encode())

    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        self.rfile.read(length)
        if self.path == "/v1/audio/speech":
            return self._send(200, b"RIFFfakewav", "audio/wav")
        self._send(404, json.dumps({"error": "not found"}).encode())

    def log_message(self, *args):
        pass

HTTPServer(("127.0.0.1", int(os.environ["TTS_PORT"])), H).serve_forever()
`;

async function makeFakeDataDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "oc-tts-service-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, "venv", "bin"), { recursive: true });
  await fs.mkdir(path.join(dir, "voices"), { recursive: true });
  await fs.writeFile(path.join(dir, "installed.json"), JSON.stringify({ version: 1 }));
  await fs.writeFile(path.join(dir, "venv", "bin", "python"), FAKE_PYTHON, { mode: 0o755 });
  return dir;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForReady(base, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/state`, { headers: { authorization: "Bearer test" } });
      if (res.ok) {
        const state = await res.json();
        if (state.phase === "ready") return state;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`service did not become ready: ${lastError?.message ?? "timeout"}`);
}

async function waitForListening(base, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/health`);
      return res.status;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  throw new Error("service did not start listening");
}

async function startService(t, { token = "test", dataDir } = {}) {
  const port = await freePort();
  const env = {
    ...process.env,
    OPENCHAMBER_SERVICE_PORT: String(port),
    OPENCHAMBER_SERVICE_DATA_DIR: dataDir || (await makeFakeDataDir(t)),
  };
  if (token === null) delete env.OPENCHAMBER_SERVICE_TOKEN;
  else env.OPENCHAMBER_SERVICE_TOKEN = token;
  const child = spawn(process.execPath, [serviceEntry], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  return { port, child, base: `http://127.0.0.1:${port}`, dataDir: env.OPENCHAMBER_SERVICE_DATA_DIR };
}

test("service health and auth", async (t) => {
  const { child, base } = await startService(t);
  const state = await waitForReady(base);
  assert.equal(state.installed, true);
  assert.ok(state.port > 0);
  assert.equal(state.url, `http://127.0.0.1:${state.port}/v1`);

  const res = await fetch(`${base}/health`, { headers: { authorization: "Bearer test" } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, phase: "ready" });

  const unauthorized = await fetch(`${base}/health`);
  assert.equal(unauthorized.status, 401);

  const wrongToken = await fetch(`${base}/health`, {
    headers: { authorization: "Bearer nope" },
  });
  assert.equal(wrongToken.status, 401);

  child.kill("SIGTERM");
  const code = await new Promise((resolve) => child.once("exit", resolve));
  assert.equal(code, 0);
});

test("service rejects requests when token is missing", async (t) => {
  const { child, base } = await startService(t, { token: null });
  assert.equal(await waitForListening(base), 401);

  const noAuth = await fetch(`${base}/health`);
  assert.equal(noAuth.status, 401);
  const emptyBearer = await fetch(`${base}/health`, {
    headers: { authorization: "Bearer " },
  });
  assert.equal(emptyBearer.status, 401);

  child.kill("SIGTERM");
  await new Promise((resolve) => child.once("exit", resolve));
});

test("service exposes settings, logs and test proxy", async (t) => {
  const { child, base } = await startService(t);
  await waitForReady(base);
  const headers = { authorization: "Bearer test" };

  const initial = await (await fetch(`${base}/settings`, { headers })).json();
  assert.equal(initial.ok, true);
  assert.equal(initial.settings.voice, "baya");
  assert.equal(initial.settings.speed, 1.0);
  assert.equal(initial.settings.dictionary.API, "апи");
  assert.equal(initial.settings.dictionary.TTS, "тэ тэ эс");

  const put = await fetch(`${base}/settings`, {
    method: "PUT",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ voice: "kseniya", speed: 1.1, dictionary: { TTS: "тэ тэ эс" } }),
  });
  assert.equal(put.status, 200);
  const updated = await put.json();
  assert.equal(updated.settings.voice, "kseniya");
  assert.equal(updated.settings.speed, 1.1);
  assert.deepEqual(updated.settings.dictionary, { TTS: "тэ тэ эс" });

  const badPut = await fetch(`${base}/settings`, {
    method: "PUT",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ speed: 99 }),
  });
  assert.equal(badPut.status, 400);

  const audio = await fetch(`${base}/test`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ text: "Привет" }),
  });
  assert.equal(audio.status, 200);
  assert.equal(audio.headers.get("content-type"), "audio/wav");
  assert.equal(Buffer.from(await audio.arrayBuffer()).toString(), "RIFFfakewav");

  const audioJson = await fetch(`${base}/test`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ input: "Привет", response_format: "wav", encoding: "base64" }),
  });
  assert.equal(audioJson.status, 200);
  const parsedAudio = await audioJson.json();
  assert.equal(parsedAudio.ok, true);
  assert.equal(parsedAudio.contentType, "audio/wav");
  assert.equal(Buffer.from(parsedAudio.audio, "base64").toString(), "RIFFfakewav");

  const logs = await (await fetch(`${base}/logs`, { headers })).json();
  assert.ok(logs.lines.length > 0);
  assert.ok(logs.lines.some((line) => line.includes("settings updated")));

  child.kill("SIGTERM");
  await new Promise((resolve) => child.once("exit", resolve));
});
