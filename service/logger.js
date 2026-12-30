import fs from "node:fs";
import path from "node:path";

const LOG_FILE = "service.log";

export function log(dataDir, level, message) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const line = `[${new Date().toISOString()}] [${level}] ${String(message).replace(/[\r\n]+$/, "")}`;
    fs.appendFileSync(path.join(dataDir, LOG_FILE), line + "\n");
  } catch {
    // Logging must never break the service.
  }
}

export function tail(dataDir, limit = 200) {
  const n = Number.isInteger(limit) && limit > 0 ? limit : 200;
  try {
    const text = fs.readFileSync(path.join(dataDir, LOG_FILE), "utf8");
    const lines = text.split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    return lines.slice(-n);
  } catch {
    return [];
  }
}

export function createLogger(dataDir) {
  return {
    info: (message) => log(dataDir, "info", message),
    warn: (message) => log(dataDir, "warn", message),
    error: (message) => log(dataDir, "error", message),
    child: (message) => log(dataDir, "child", message),
    log: (level, message) => log(dataDir, level, message),
    tail: (limit) => tail(dataDir, limit),
  };
}
