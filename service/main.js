import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createLogger } from "./logger.js";
import {
  ensureInstalled,
  isInstalled,
  killActiveProcesses,
  removeInstalled,
  startServer,
  stopChild,
} from "./provision.js";
import { DEFAULT_DICTIONARY, read as readSettings, write as writeSettings } from "./settings.js";

const PORT = Number(process.env.OPENCHAMBER_SERVICE_PORT || 0);
const TOKEN = process.env.OPENCHAMBER_SERVICE_TOKEN || "";
const DATA_DIR =
  process.env.OPENCHAMBER_SERVICE_DATA_DIR ||
  path.join(os.homedir(), ".config/openchamber/extension-data/openchamber-tts");

const logger = createLogger(DATA_DIR);
const state = {
  phase: "starting",
  message: "Starting",
  error: null,
  port: null,
};

let child = null;
let busy = false;
let stopping = false;
let bootstrapPromise = null;
let reinstallPromise = null;

function setPhase(phase, message = "") {
  state.phase = phase;
  state.message = message;
  if (phase !== "error") state.error = null;
  logger.info(`phase: ${phase}${message ? ` - ${message}` : ""}`);
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function readJson(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error("payload too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          return reject(Object.assign(new Error("invalid json"), { status: 400 }));
        }
        resolve(value);
      } catch {
        reject(Object.assign(new Error("invalid json"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function pipeLines(stream, write) {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop();
    for (const line of lines) if (line.trim()) write(line);
  });
  stream.on("end", () => {
    if (buffer.trim()) write(buffer);
  });
}

function attachChild(childProcess) {
  pipeLines(childProcess.stdout, (line) => logger.child(line));
  pipeLines(childProcess.stderr, (line) => logger.child(line));
  childProcess.once("exit", (code, signal) => {
    if (child === childProcess) child = null;
    if (stopping) return;
    if (state.phase === "ready") {
      state.phase = "error";
      state.error = `TTS server exited (${code ?? signal})`;
      state.port = null;
      state.message = "TTS server stopped";
      logger.error(state.error);
    }
  });
}

async function startPython() {
  let started;
  try {
    started = await startServer({
      dataDir: DATA_DIR,
      settings: readSettings(DATA_DIR),
      onSpawn: (childProcess) => {
        child = childProcess;
        attachChild(childProcess);
      },
    });
  } catch (error) {
    if (child) await stopPython();
    throw error;
  }
  if (stopping) {
    await stopPython();
    return;
  }
  state.port = started.port;
  setPhase("ready", "Ready");
}

function onProgress(phase, message) {
  if (phase === "ready") setPhase("starting", "Starting TTS server");
  else setPhase(phase, message);
}

async function bootstrap() {
  busy = true;
  try {
    setPhase("starting", "Checking installation");
    // Materialise defaults so the Python server sees the built-in dictionary even before the panel saves anything.
    const current = readSettings(DATA_DIR);
    if (Object.keys(current.dictionary).length === 0) current.dictionary = { ...DEFAULT_DICTIONARY };
    writeSettings(DATA_DIR, current);
    await ensureInstalled({ dataDir: DATA_DIR, onProgress });
    if (stopping) return;
    await startPython();
  } catch (error) {
    if (stopping) return;
    state.phase = "error";
    state.message = "Installation failed";
    state.error = String(error?.message || error);
    state.port = null;
    logger.error(`startup failed: ${state.error}`);
  } finally {
    busy = false;
  }
}

async function stopPython() {
  const current = child;
  child = null;
  state.port = null;
  await stopChild(current);
}

async function handle(req, res, url) {
  if (req.method === "GET" && url.pathname === "/health") {
    sendJson(res, 200, { ok: true, phase: state.phase });
    return;
  }

  if (req.method === "GET" && url.pathname === "/state") {
    sendJson(res, 200, {
      ok: true,
      phase: state.phase,
      message: state.message,
      error: state.error,
      port: state.port,
      url: state.port ? `http://127.0.0.1:${state.port}/v1` : null,
      installed: isInstalled(DATA_DIR),
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/logs") {
    const limit = Number(url.searchParams.get("lines") || 200);
    sendJson(res, 200, { ok: true, lines: logger.tail(Number.isInteger(limit) && limit > 0 ? limit : 200) });
    return;
  }

  if (req.method === "GET" && url.pathname === "/settings") {
    sendJson(res, 200, { ok: true, settings: readSettings(DATA_DIR) });
    return;
  }

  if (req.method === "PUT" && url.pathname === "/settings") {
    try {
      const patch = await readJson(req);
      const settings = writeSettings(DATA_DIR, patch);
      logger.info(`settings updated: voice=${settings.voice} speed=${settings.speed}`);
      sendJson(res, 200, { ok: true, settings });
    } catch (error) {
      sendJson(res, error.status || 400, { ok: false, error: error.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/restart") {
    if (busy) {
      sendJson(res, 409, { ok: false, error: "busy" });
      return;
    }
    if (!isInstalled(DATA_DIR)) {
      sendJson(res, 409, { ok: false, error: "not-installed" });
      return;
    }
    busy = true;
    try {
      setPhase("starting", "Restarting TTS server");
      await stopPython();
      if (!stopping) await startPython();
      sendJson(res, 200, { ok: true, port: state.port });
    } catch (error) {
      state.phase = "error";
      state.message = "Restart failed";
      state.error = String(error?.message || error);
      state.port = null;
      logger.error(`restart failed: ${state.error}`);
      sendJson(res, 500, { ok: false, error: state.error });
    } finally {
      busy = false;
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/reinstall") {
    if (busy) {
      sendJson(res, 409, { ok: false, error: "busy" });
      return;
    }
    busy = true;
    setPhase("starting", "Reinstalling");
    reinstallPromise = (async () => {
      try {
        await stopPython();
        await killActiveProcesses();
        await removeInstalled(DATA_DIR);
        if (stopping) return;
        await ensureInstalled({ dataDir: DATA_DIR, onProgress });
        if (stopping) return;
        await startPython();
      } catch (error) {
        if (stopping) return;
        state.phase = "error";
        state.message = "Reinstall failed";
        state.error = String(error?.message || error);
        state.port = null;
        logger.error(`reinstall failed: ${state.error}`);
      } finally {
        busy = false;
      }
    })();
    sendJson(res, 202, { ok: true, started: true });
    return;
  }

  if (req.method === "POST" && url.pathname === "/test") {
    if (!child || !state.port) {
      sendJson(res, 503, { ok: false, error: "not-ready" });
      return;
    }
    const body = await readJson(req);
    const payload = { ...body };
    if (payload.input === undefined) payload.input = payload.text ?? "Проверка голоса";
    delete payload.text;
    // Panel serviceRequest answers are UTF-8 text only, so audio can be requested as base64 JSON.
    const asJson = payload.encoding === "base64";
    delete payload.encoding;
    const upstream = await fetch(`http://127.0.0.1:${state.port}/v1/audio/speech`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const buffer = Buffer.from(await upstream.arrayBuffer());
    if (asJson) {
      if (!upstream.ok) {
        let message = `TTS server error (${upstream.status})`;
        try {
          const parsed = JSON.parse(buffer.toString("utf8"));
          if (parsed && typeof parsed.error === "string") message = parsed.error;
        } catch {}
        sendJson(res, upstream.status, { ok: false, error: message });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        contentType: upstream.headers.get("content-type") || "audio/mpeg",
        audio: buffer.toString("base64"),
      });
      return;
    }
    res.writeHead(upstream.status, {
      "content-type": upstream.headers.get("content-type") || "application/json",
      "content-length": buffer.length,
    });
    res.end(buffer);
    return;
  }

  sendJson(res, 404, { ok: false, error: "not-found" });
}

const server = http.createServer(async (req, res) => {
  const auth = req.headers.authorization || "";
  if (!TOKEN || auth !== `Bearer ${TOKEN}`) {
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return;
  }
  const url = new URL(req.url || "/", "http://127.0.0.1");
  try {
    await handle(req, res, url);
  } catch (error) {
    if (!res.headersSent) {
      sendJson(res, error.status || 500, { ok: false, error: String(error?.message || error) });
    } else {
      res.end();
    }
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[openchamber-tts] service listening on 127.0.0.1:${server.address().port}`);
  bootstrapPromise = bootstrap();
});

async function shutdown() {
  if (stopping) return;
  stopping = true;
  logger.info("shutting down");
  await Promise.all([stopPython(), killActiveProcesses()]);
  // Let aborted bootstrap/reinstall finish cleanup (removeInstalled) before exiting.
  await Promise.allSettled([bootstrapPromise, reinstallPromise].filter(Boolean));
  await Promise.all([stopPython(), killActiveProcesses()]);
  server.close(() => process.exit(0));
  // Do not hang on keep-alive connections.
  setTimeout(() => process.exit(0), 1000).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
