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
import json, os, sys, time
if len(sys.argv) > 1 and sys.argv[1] == "-c":
    sys.exit(0)
pid_file = os.environ.get("TTS_PID_FILE")
if pid_file:
    with open(pid_file, "w") as f:
        f.write(str(os.getpid()))
if os.environ.get("TTS_FAKE_HANG"):
    while True:
        time.sleep(1)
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

const SHIM_UV = `#!/bin/sh
if [ "$SHIM_UV_HANG" = "1" ] && [ "$1" = "venv" ]; then
  if [ -n "$SHIM_UV_PID_FILE" ]; then echo $$ > "$SHIM_UV_PID_FILE"; fi
  sleep 60
fi
if [ "$1" = "venv" ]; then
  for last in "$@"; do :; done
  mkdir -p "$last/bin"
  cp "$FAKE_PYTHON" "$last/bin/python"
  chmod +x "$last/bin/python"
  exit 0
fi
exit 0
`;

const SHIM_CURL = `#!/bin/sh
out=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "-o" ]; then out="$arg"; fi
  prev="$arg"
done
if [ -n "$out" ]; then
  mkdir -p "$(dirname "$out")"
  printf 'fake-model-data' > "$out"
fi
exit 0
`;

async function tempDir(t, prefix = "oc-tts-cleanup-") {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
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

async function writeShims(dir) {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "uv"), SHIM_UV, { mode: 0o755 });
  await fs.writeFile(path.join(dir, "curl"), SHIM_CURL, { mode: 0o755 });
}

async function makeFakeDataDir(t) {
  const dir = await tempDir(t, "oc-tts-cleanup-data-");
  await fs.mkdir(path.join(dir, "venv", "bin"), { recursive: true });
  await fs.mkdir(path.join(dir, "voices"), { recursive: true });
  await fs.writeFile(path.join(dir, "installed.json"), JSON.stringify({ version: 1 }));
  await fs.writeFile(path.join(dir, "settings.json"), JSON.stringify({ voice: "aidar", speed: 1.1, dictionary: {} }));
  await fs.writeFile(path.join(dir, "venv", "bin", "python"), FAKE_PYTHON, { mode: 0o755 });
  return dir;
}

async function startService(t, { dataDir, shimDir, extraEnv = {} }) {
  const port = await freePort();
  const child = spawn(process.execPath, [serviceEntry], {
    env: {
      ...process.env,
      OPENCHAMBER_SERVICE_PORT: String(port),
      OPENCHAMBER_SERVICE_TOKEN: "test",
      OPENCHAMBER_SERVICE_DATA_DIR: dataDir,
      PATH: `${shimDir}:${process.env.PATH}`,
      FAKE_PYTHON: path.join(shimDir, "fake-python"),
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  return { child, port, base: `http://127.0.0.1:${port}` };
}

function waitExit(child, timeoutMs = 5000) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("service did not exit")), timeoutMs);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

async function waitForState(base, predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/state`, { headers: { authorization: "Bearer test" } });
      if (res.ok) {
        last = await res.json();
        if (predicate(last)) return last;
      }
    } catch {
      // service not listening yet
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`state condition not met: ${JSON.stringify(last)}`);
}

async function waitForFile(file, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = await fs.readFile(file, "utf8");
      if (text.trim()) return Number(text.trim());
    } catch {
      // not written yet
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`file not written: ${file}`);
}

async function waitGone(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`process still alive: ${pid}`);
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

async function exists(file) {
  return fs
    .stat(file)
    .then(() => true)
    .catch(() => false);
}

async function setupShims(t) {
  const shimDir = await tempDir(t, "oc-tts-cleanup-shims-");
  await fs.writeFile(path.join(shimDir, "fake-python"), FAKE_PYTHON, { mode: 0o755 });
  await writeShims(shimDir);
  return shimDir;
}

test("SIGTERM stops python child and preserves data dir", async (t) => {
  const shimDir = await setupShims(t);
  const dataDir = await makeFakeDataDir(t);
  const pidFile = path.join(await tempDir(t), "python.pid");
  const { child, base } = await startService(t, { dataDir, shimDir, extraEnv: { TTS_PID_FILE: pidFile } });
  await waitForState(base, (s) => s.phase === "ready");
  const pid = await waitForFile(pidFile);
  assert.equal(isAlive(pid), true);

  child.kill("SIGTERM");
  assert.equal(await waitExit(child), 0);
  await waitGone(pid);
  assert.equal(await exists(path.join(dataDir, "settings.json")), true);
  assert.equal(await exists(path.join(dataDir, "installed.json")), true);
  assert.equal(await exists(path.join(dataDir, "venv", "bin", "python")), true);
});

test("SIGTERM during startup leaves no python child", async (t) => {
  const shimDir = await setupShims(t);
  const dataDir = await makeFakeDataDir(t);
  const pidFile = path.join(await tempDir(t), "python-startup.pid");
  const { child } = await startService(t, {
    dataDir,
    shimDir,
    extraEnv: { TTS_PID_FILE: pidFile, TTS_FAKE_HANG: "1" },
  });
  const pid = await waitForFile(pidFile);
  assert.equal(isAlive(pid), true);

  child.kill("SIGTERM");
  await waitExit(child);
  await waitGone(pid);
  assert.equal(await exists(path.join(dataDir, "settings.json")), true);
});

test("SIGTERM during provisioning kills in-flight child", async (t) => {
  const shimDir = await setupShims(t);
  const dataDir = await tempDir(t, "oc-tts-cleanup-provision-");
  const uvPidFile = path.join(await tempDir(t), "uv.pid");
  const { child } = await startService(t, {
    dataDir,
    shimDir,
    extraEnv: { SHIM_UV_HANG: "1", SHIM_UV_PID_FILE: uvPidFile },
  });
  const uvPid = await waitForFile(uvPidFile);
  assert.equal(isAlive(uvPid), true);

  child.kill("SIGTERM");
  await waitExit(child);
  await waitGone(uvPid);
  assert.equal(await exists(path.join(dataDir, "installed.json")), false);
  assert.equal(await exists(path.join(dataDir, "bin")), false);
  assert.equal(await exists(path.join(dataDir, "venv")), false);
});

test("POST /restart replaces python child", async (t) => {
  const shimDir = await setupShims(t);
  const dataDir = await makeFakeDataDir(t);
  const pidFile = path.join(await tempDir(t), "python-restart.pid");
  const { child, base } = await startService(t, { dataDir, shimDir, extraEnv: { TTS_PID_FILE: pidFile } });
  await waitForState(base, (s) => s.phase === "ready");
  const firstPid = await waitForFile(pidFile);

  const res = await fetch(`${base}/restart`, {
    method: "POST",
    headers: { authorization: "Bearer test" },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.ok(body.port > 0);

  await waitGone(firstPid);
  const secondPid = await waitForFile(pidFile);
  assert.notEqual(secondPid, firstPid);
  assert.equal(isAlive(secondPid), true);

  child.kill("SIGTERM");
  await waitExit(child);
  await waitGone(secondPid);
});

test("POST /reinstall removes and recreates venv/models, preserving settings", async (t) => {
  const shimDir = await setupShims(t);
  const dataDir = await makeFakeDataDir(t);
  const pidFile = path.join(await tempDir(t), "python-reinstall.pid");
  const sentinel = path.join(dataDir, "venv", "old-file");
  await fs.writeFile(sentinel, "stale");
  const { child, base } = await startService(t, { dataDir, shimDir, extraEnv: { TTS_PID_FILE: pidFile } });
  await waitForState(base, (s) => s.phase === "ready");
  const firstPid = await waitForFile(pidFile);

  const res = await fetch(`${base}/reinstall`, {
    method: "POST",
    headers: { authorization: "Bearer test" },
  });
  assert.equal(res.status, 202);

  // Wait until reinstall finished and server is ready again (phase leaves ready during reinstall).
  await waitForState(base, (s) => s.phase === "ready" && s.installed && s.port && s.port > 0, 10000);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !(await exists(path.join(dataDir, "installed.json")))) {
    await new Promise((r) => setTimeout(r, 50));
  }
  await waitGone(firstPid);
  assert.equal(await exists(sentinel), false, "old venv should be removed");
  assert.equal(await exists(path.join(dataDir, "venv", "bin", "python")), true);
  assert.equal(await exists(path.join(dataDir, "voices", "en_US-lessac-medium.onnx")), true);
  assert.equal(await exists(path.join(dataDir, "voices", "en_US-lessac-medium.onnx.json")), true);
  assert.equal(await exists(path.join(dataDir, "installed.json")), true);
  const settings = JSON.parse(await fs.readFile(path.join(dataDir, "settings.json"), "utf8"));
  assert.equal(settings.voice, "aidar");

  const secondPid = await waitForFile(pidFile);
  assert.notEqual(secondPid, firstPid);
  assert.equal(isAlive(secondPid), true);

  child.kill("SIGTERM");
  await waitExit(child);
  await waitGone(secondPid);
});
