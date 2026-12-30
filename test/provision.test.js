import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureInstalled, startServer, stopChild } from "../service/provision.js";
import { read as readSettings, write as writeSettings } from "../service/settings.js";
import { createLogger, tail } from "../service/logger.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

async function tempDir(t, prefix = "oc-tts-test-") {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

const FAKE_PYTHON = `#!/usr/bin/env python3
import json, os, sys
from http.server import BaseHTTPRequestHandler, HTTPServer

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({"ok": True, "model_loaded": False, "data_dir": os.environ.get("TTS_DATA_DIR")}).encode()
        self.send_response(200 if self.path == "/health" else 404)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        self.rfile.read(length)
        body = b"RIFFfakewav"
        self.send_response(200)
        self.send_header("Content-Type", "audio/wav")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass

HTTPServer(("127.0.0.1", int(os.environ["TTS_PORT"])), H).serve_forever()
`;

function makeFakeRun({ calls, failOn } = {}) {
  return async (cmd, args, opts = {}) => {
    calls?.push({ cmd, args, opts });
    const base = path.basename(cmd);
    if (base === "curl" && args.some((a) => a.includes("install.sh"))) {
      return { stdout: "#!/bin/sh\necho uv\n", stderr: "" };
    }
    if (base === "sh") {
      const binDir = opts.env.UV_INSTALL_DIR;
      await fs.mkdir(binDir, { recursive: true });
      await fs.writeFile(path.join(binDir, "uv"), "#!/bin/sh\n", { mode: 0o755 });
      return { stdout: "", stderr: "" };
    }
    if (base === "uv" && args[0] === "venv") {
      if (failOn === "venv") throw new Error("venv failed");
      const venvDir = args[args.length - 1];
      await fs.mkdir(path.join(venvDir, "bin"), { recursive: true });
      await fs.writeFile(path.join(venvDir, "bin", "python"), "#!/bin/sh\n", { mode: 0o755 });
      return { stdout: "", stderr: "" };
    }
    if (base === "uv" && args[0] === "pip") {
      if (failOn === "pip") throw new Error("pip failed");
      return { stdout: "", stderr: "" };
    }
    if (base === "python" && args[0] === "-c") {
      if (failOn === "silero") throw new Error("silero failed");
      return { stdout: "", stderr: "" };
    }
    if (base === "curl") {
      const outIndex = args.indexOf("-o");
      const dest = args[outIndex + 1];
      if (failOn === "voice" && dest.endsWith(".onnx.json")) throw new Error("voice failed");
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, "fake-model-data");
      return { stdout: "", stderr: "" };
    }
    throw new Error(`unexpected command: ${cmd} ${args.join(" ")}`);
  };
}

async function exists(file) {
  return fs
    .stat(file)
    .then(() => true)
    .catch(() => false);
}

test("settings read returns defaults when missing", async (t) => {
  const dir = await tempDir(t);
  const defaults = readSettings(dir);
  assert.equal(defaults.voice, "baya");
  assert.equal(defaults.speed, 1.0);
  assert.equal(defaults.dictionary.API, "апи");
  assert.equal(defaults.dictionary.TTS, "тэ тэ эс");
  assert.equal(defaults.dictionary.OpenChamber, "опенчеймбер");
});

test("settings round-trip and patch merge", async (t) => {
  const dir = await tempDir(t);
  const written = writeSettings(dir, { voice: "aidar", dictionary: { API: "апи" } });
  assert.deepEqual(written, { voice: "aidar", speed: 1.0, dictionary: { API: "апи" } });
  assert.deepEqual(readSettings(dir), written);

  const patched = writeSettings(dir, { speed: 1.25 });
  assert.deepEqual(patched, { voice: "aidar", speed: 1.25, dictionary: { API: "апи" } });
  assert.deepEqual(readSettings(dir), patched);
  assert.throws(() => writeSettings(dir, { speed: 9 }), /speed/);
});

test("logger tail returns last lines", async (t) => {
  const dir = await tempDir(t);
  assert.deepEqual(tail(dir, 5), []);
  const logger = createLogger(dir);
  logger.info("one");
  logger.warn("two");
  logger.error("three");
  const lines = logger.tail(2);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /two$/);
  assert.match(lines[1], /three$/);
});

test("provision installs uv, venv, deps, models and writes marker last", async (t) => {
  const dir = await tempDir(t);
  const calls = [];
  const phases = [];
  const run = makeFakeRun({ calls });
  let markerExistedBeforeModels = false;

  const recordingRun = async (cmd, args, opts) => {
    if (args[0] === "pip") {
      markerExistedBeforeModels = await exists(path.join(dir, "installed.json"));
    }
    return run(cmd, args, opts);
  };

  await ensureInstalled({
    dataDir: dir,
    onProgress: (phase) => phases.push(phase),
    deps: { run: recordingRun, which: () => null },
  });

  assert.deepEqual(phases, ["python", "deps", "models", "ready"]);
  assert.equal(markerExistedBeforeModels, false);
  assert.ok(await exists(path.join(dir, "installed.json")));
  assert.ok(await exists(path.join(dir, "bin", "uv")));
  assert.ok(await exists(path.join(dir, "venv", "bin", "python")));
  assert.ok(await exists(path.join(dir, "voices", "en_US-lessac-medium.onnx")));
  assert.ok(await exists(path.join(dir, "voices", "en_US-lessac-medium.onnx.json")));

  const installCall = calls.find((c) => c.cmd === "curl" && c.args.some((a) => a.includes("install.sh")));
  assert.ok(installCall, "expected uv installer download");
  assert.match(installCall.args.at(-1), /^https:\/\/astral\.sh\/uv\/\d+\.\d+\.\d+\/install\.sh$/);
  const shCall = calls.find((c) => c.cmd === "sh");
  assert.equal(shCall.opts.env.UV_INSTALL_DIR, path.join(dir, "bin"));
  assert.match(shCall.opts.env.UV_VERSION, /^\d+\.\d+\.\d+$/);
  const venvCall = calls.find((c) => path.basename(c.cmd) === "uv" && c.args[0] === "venv");
  assert.deepEqual(venvCall.args.slice(1), ["--python", "3.12", path.join(dir, "venv")]);
  const pipCall = calls.find((c) => path.basename(c.cmd) === "uv" && c.args[0] === "pip");
  assert.equal(pipCall.args[pipCall.args.indexOf("-r") + 1], path.join(root, "python", "requirements.txt"));
  const sileroCall = calls.find((c) => path.basename(c.cmd) === "python" && c.args[0] === "-c");
  assert.equal(sileroCall.opts.env.TORCH_HOME, path.join(dir, "torch"));
});

test("provision uses uv from PATH and skips when marker exists", async (t) => {
  const dir = await tempDir(t);
  const calls = [];
  await ensureInstalled({
    dataDir: dir,
    deps: { run: makeFakeRun({ calls }), which: (cmd) => (cmd === "uv" ? "/usr/local/bin/uv" : null) },
  });
  assert.ok(!calls.some((c) => c.cmd === "sh" || c.args.some((a) => a.includes("install.sh"))));
  assert.ok(!(await exists(path.join(dir, "bin", "uv"))));

  const secondCalls = [];
  const phases = [];
  await ensureInstalled({
    dataDir: dir,
    onProgress: (phase) => phases.push(phase),
    deps: {
      run: async (cmd, args) => {
        secondCalls.push({ cmd, args });
        throw new Error("should not run");
      },
      which: () => {
        throw new Error("should not check");
      },
    },
  });
  assert.deepEqual(secondCalls, []);
  assert.deepEqual(phases, ["ready"]);
});

test("provision removes partial install on failure", async (t) => {
  const dir = await tempDir(t);
  await fs.writeFile(path.join(dir, "settings.json"), '{"voice":"baya"}\n');
  await assert.rejects(
    ensureInstalled({
      dataDir: dir,
      deps: { run: makeFakeRun({ failOn: "voice" }), which: () => null },
    }),
    /voice failed/,
  );
  assert.equal(await exists(path.join(dir, "installed.json")), false);
  assert.equal(await exists(path.join(dir, "venv")), false);
  assert.equal(await exists(path.join(dir, "bin")), false);
  assert.equal(await exists(path.join(dir, "voices")), false);
  assert.equal(await exists(path.join(dir, "torch")), false);
  assert.equal(await exists(path.join(dir, "settings.json")), true);
});

test("startServer spawns python, waits for health and passes settings", async (t) => {
  const dir = await tempDir(t);
  await fs.mkdir(path.join(dir, "venv", "bin"), { recursive: true });
  await fs.mkdir(path.join(dir, "voices"), { recursive: true });
  await fs.writeFile(path.join(dir, "venv", "bin", "python"), FAKE_PYTHON, { mode: 0o755 });
  await fs.writeFile(path.join(dir, "installed.json"), "{}\n");

  const started = await startServer({
    dataDir: dir,
    settings: { voice: "aidar", speed: 1.2, dictionary: {} },
    timeoutMs: 5000,
  });
  t.after(() => stopChild(started.child));
  assert.ok(started.port > 0);
  const res = await fetch(`http://127.0.0.1:${started.port}/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.data_dir, dir);
  assert.deepEqual(readSettings(dir), { voice: "aidar", speed: 1.2, dictionary: {} });

  await stopChild(started.child);
  assert.ok(started.child.exitCode !== null || started.child.signalCode !== null);
});

test("startServer persists and reuses preferred port across restarts", async (t) => {
  const dir = await tempDir(t);
  await fs.mkdir(path.join(dir, "venv", "bin"), { recursive: true });
  await fs.mkdir(path.join(dir, "voices"), { recursive: true });
  await fs.writeFile(path.join(dir, "venv", "bin", "python"), FAKE_PYTHON, { mode: 0o755 });
  await fs.writeFile(path.join(dir, "installed.json"), "{}\n");

  const first = await startServer({ dataDir: dir, timeoutMs: 5000 });
  assert.ok(first.port > 0);
  const saved = JSON.parse(await fs.readFile(path.join(dir, "port.json"), "utf8"));
  assert.equal(saved.port, first.port);
  await stopChild(first.child);

  const second = await startServer({ dataDir: dir, timeoutMs: 5000 });
  t.after(() => stopChild(second.child));
  assert.equal(second.port, first.port);
  const res = await fetch(`http://127.0.0.1:${second.port}/health`);
  assert.equal(res.status, 200);
  await stopChild(second.child);
});

test("startServer falls back to a free port when preferred port is busy", async (t) => {
  const dir = await tempDir(t);
  await fs.mkdir(path.join(dir, "venv", "bin"), { recursive: true });
  await fs.mkdir(path.join(dir, "voices"), { recursive: true });
  await fs.writeFile(path.join(dir, "venv", "bin", "python"), FAKE_PYTHON, { mode: 0o755 });
  await fs.writeFile(path.join(dir, "installed.json"), "{}\n");

  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  t.after(() => blocker.close());
  const busyPort = blocker.address().port;
  await fs.writeFile(path.join(dir, "port.json"), JSON.stringify({ port: busyPort }));

  const started = await startServer({ dataDir: dir, timeoutMs: 5000 });
  t.after(() => stopChild(started.child));
  assert.notEqual(started.port, busyPort);
  const saved = JSON.parse(await fs.readFile(path.join(dir, "port.json"), "utf8"));
  assert.equal(saved.port, started.port);
  const res = await fetch(`http://127.0.0.1:${started.port}/health`);
  assert.equal(res.status, 200);
  await stopChild(started.child);
});
