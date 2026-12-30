import { spawn } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync } from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { write as writeSettings } from "./settings.js";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PYTHON_DIR = path.join(ROOT, "python");
const REQUIREMENTS = path.join(PYTHON_DIR, "requirements.txt");
const SERVER_SCRIPT = path.join(PYTHON_DIR, "tts_server.py");
const MARKER = "installed.json";
const VOICE_FILES = ["en_US-lessac-medium.onnx", "en_US-lessac-medium.onnx.json"];
const VOICE_BASE_URL = "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/lessac/medium";
const UV_VERSION = /^\d+\.\d+\.\d+$/.test(process.env.UV_VERSION || "") ? process.env.UV_VERSION : "0.12.18";
const UV_INSTALL_URL = `https://astral.sh/uv/${UV_VERSION}/install.sh`;
const INSTALL_PARTS = ["bin", "venv", "voices", "torch", "python", "cache", MARKER, `${MARKER}.tmp`];
const SILERO_SNIPPET =
  "import torch; torch.hub.load('snakers4/silero-models', 'silero_tts', language='ru', speaker='v4_ru', trust_repo=True)";

const activeProcesses = new Set();

function defaultRun(cmd, args, { env = {}, cwd, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      env: { ...process.env, ...env },
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    activeProcesses.add(child);
    let stdout = "";
    let stderr = "";
    let settled = false;
    let exitTimer = null;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(exitTimer);
      activeProcesses.delete(child);
      if (code === 0) resolve({ stdout, stderr });
      else {
        const detail = stderr.trim() || stdout.trim();
        reject(new Error(`command failed (${code}): ${cmd} ${args.join(" ")}${detail ? `\n${detail}` : ""}`));
      }
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(exitTimer);
      activeProcesses.delete(child);
      reject(error);
    });
    // A grandchild holding stdio open can delay "close"; settle shortly after "exit".
    child.on("exit", (code) => {
      exitTimer = setTimeout(() => finish(code), 250);
    });
    child.on("close", (code) => finish(code));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

export async function killActiveProcesses(timeoutMs = 2000) {
  const children = [...activeProcesses];
  activeProcesses.clear();
  await Promise.all(children.map((child) => stopChild(child, timeoutMs)));
}

function findOnPath(cmd) {
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, cmd);
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // not executable or missing
    }
  }
  return null;
}

export function isInstalled(dataDir) {
  return existsSync(path.join(dataDir, MARKER));
}

export async function removeInstalled(dataDir) {
  for (const part of INSTALL_PARTS) {
    await fs.rm(path.join(dataDir, part), { recursive: true, force: true });
  }
}

function uvEnv(dataDir) {
  return {
    UV_CACHE_DIR: path.join(dataDir, "cache"),
    UV_PYTHON_INSTALL_DIR: path.join(dataDir, "python"),
    UV_NO_CONFIG: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
}

async function resolveUv(dataDir, deps) {
  const local = path.join(dataDir, "bin", "uv");
  if (existsSync(local)) return local;
  const system = deps.which("uv");
  if (system) return system;
  await fs.mkdir(path.join(dataDir, "bin"), { recursive: true });
  const script = await deps.run("curl", ["-LsSf", UV_INSTALL_URL]);
  await deps.run("sh", ["-s"], {
    input: script.stdout,
    env: { UV_INSTALL_DIR: path.join(dataDir, "bin"), UV_NO_MODIFY_PATH: "1", UV_VERSION },
  });
  if (!existsSync(local)) {
    throw new Error(`uv installation failed: ${local} not found`);
  }
  return local;
}

export async function ensureInstalled({ dataDir, onProgress = () => {}, deps = {} } = {}) {
  if (!dataDir) throw new TypeError("dataDir is required");
  const run = deps.run || defaultRun;
  const which = deps.which || findOnPath;

  if (isInstalled(dataDir)) {
    onProgress("ready", "Already installed");
    return;
  }

  await fs.mkdir(dataDir, { recursive: true });
  const venvDir = path.join(dataDir, "venv");
  const venvPython = path.join(venvDir, "bin", "python");
  const voicesDir = path.join(dataDir, "voices");
  const torchHome = path.join(dataDir, "torch");

  try {
    onProgress("python", "Preparing Python environment");
    const uv = await resolveUv(dataDir, { run, which });
    await fs.mkdir(path.join(dataDir, "bin"), { recursive: true });
    await run(uv, ["venv", "--python", "3.12", venvDir], { env: uvEnv(dataDir) });
    if (!existsSync(venvPython)) {
      throw new Error(`python venv was not created: ${venvPython} not found`);
    }

    onProgress("deps", "Installing Python dependencies");
    await run(uv, ["pip", "install", "--python", venvPython, "-r", REQUIREMENTS], {
      env: uvEnv(dataDir),
    });

    onProgress("models", "Downloading models");
    await fs.mkdir(torchHome, { recursive: true });
    await run(venvPython, ["-c", SILERO_SNIPPET], {
      env: { TORCH_HOME: torchHome, PYTHONUNBUFFERED: "1", PYTHONDONTWRITEBYTECODE: "1" },
    });
    await fs.mkdir(voicesDir, { recursive: true });
    for (const file of VOICE_FILES) {
      const dest = path.join(voicesDir, file);
      await run("curl", ["-fL", "--retry", "3", "-o", dest, `${VOICE_BASE_URL}/${file}`]);
      const stat = await fs.stat(dest).catch(() => null);
      if (!stat || stat.size === 0) throw new Error(`failed to download Piper voice: ${file}`);
    }

    const marker = path.join(dataDir, MARKER);
    const tmpMarker = `${marker}.tmp`;
    await fs.writeFile(tmpMarker, JSON.stringify({ version: 1, installedAt: new Date().toISOString() }, null, 2) + "\n");
    await fs.rename(tmpMarker, marker);
    onProgress("ready", "Installed");
  } catch (error) {
    await removeInstalled(dataDir);
    throw error;
  }
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function portFile(dataDir) {
  return path.join(dataDir, "port.json");
}

async function readPreferredPort(dataDir) {
  try {
    const raw = JSON.parse(await fs.readFile(portFile(dataDir), "utf8"));
    const port = Number(raw?.port);
    if (Number.isInteger(port) && port > 0 && port < 65536) return port;
  } catch {
    // no saved port yet
  }
  return null;
}

async function writePreferredPort(dataDir, port) {
  await fs.mkdir(dataDir, { recursive: true });
  const file = portFile(dataDir);
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify({ port }, null, 2) + "\n");
  await fs.rename(tmp, file);
}

function canListen(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

export async function stopChild(child, timeoutMs = 3000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

export async function startServer({ dataDir, settings, timeoutMs = 30000, onSpawn = () => {} } = {}) {
  if (!dataDir) throw new TypeError("dataDir is required");
  if (settings) writeSettings(dataDir, settings);
  const venvPython = path.join(dataDir, "venv", "bin", "python");
  if (!existsSync(venvPython)) throw new Error(`python venv not found: ${venvPython}`);
  if (!existsSync(SERVER_SCRIPT)) throw new Error(`tts server not found: ${SERVER_SCRIPT}`);

  const preferred = await readPreferredPort(dataDir);
  const port = preferred && (await canListen(preferred)) ? preferred : await findFreePort();
  const child = spawn(venvPython, [SERVER_SCRIPT], {
    cwd: PYTHON_DIR,
    env: {
      ...process.env,
      TTS_PORT: String(port),
      TTS_DATA_DIR: dataDir,
      TTS_VOICES_DIR: path.join(dataDir, "voices"),
      TORCH_HOME: path.join(dataDir, "torch"),
      PYTHONUNBUFFERED: "1",
      PYTHONDONTWRITEBYTECODE: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  onSpawn(child);

  const deadline = Date.now() + timeoutMs;
  let exited = null;
  let spawnError = null;
  child.once("error", (error) => {
    spawnError = error;
  });
  child.once("exit", (code, signal) => {
    exited = { code, signal };
  });

  try {
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      if (exited) {
        throw new Error(`TTS server exited during startup (${exited.code ?? exited.signal})`);
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        if (res.ok) {
          await writePreferredPort(dataDir, port);
          return { port, child };
        }
      } catch {
        // not listening yet
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`TTS server did not become healthy within ${timeoutMs}ms`);
  } catch (error) {
    await stopChild(child);
    throw error;
  }
}
