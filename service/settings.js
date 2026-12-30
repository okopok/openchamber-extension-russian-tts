import fs from "node:fs";
import path from "node:path";

export const DEFAULT_SETTINGS = Object.freeze({
  voice: "baya",
  speed: 1.0,
  dictionary: {},
});

function defaults() {
  return { voice: DEFAULT_SETTINGS.voice, speed: DEFAULT_SETTINGS.speed, dictionary: {} };
}

function settingsPath(dataDir) {
  return path.join(dataDir, "settings.json");
}

export function read(dataDir) {
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(settingsPath(dataDir), "utf8"));
  } catch {
    raw = null;
  }
  const out = defaults();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  if (typeof raw.voice === "string" && raw.voice.trim()) out.voice = raw.voice.trim();
  const speed = Number(raw.speed);
  if (Number.isFinite(speed) && speed >= 0.25 && speed <= 4) out.speed = speed;
  if (raw.dictionary && typeof raw.dictionary === "object" && !Array.isArray(raw.dictionary)) {
    for (const [key, value] of Object.entries(raw.dictionary)) {
      if (key && typeof value === "string") out.dictionary[key] = value;
    }
  }
  return out;
}

export function write(dataDir, patch = {}) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new TypeError("settings patch must be an object");
  }
  const current = read(dataDir);
  if (patch.voice !== undefined) {
    if (typeof patch.voice !== "string" || !patch.voice.trim()) {
      throw new TypeError("voice must be a non-empty string");
    }
    current.voice = patch.voice.trim();
  }
  if (patch.speed !== undefined) {
    const speed = Number(patch.speed);
    if (!Number.isFinite(speed) || speed < 0.25 || speed > 4) {
      throw new RangeError("speed must be between 0.25 and 4.0");
    }
    current.speed = speed;
  }
  if (patch.dictionary !== undefined) {
    if (!patch.dictionary || typeof patch.dictionary !== "object" || Array.isArray(patch.dictionary)) {
      throw new TypeError("dictionary must be an object");
    }
    const dict = {};
    for (const [key, value] of Object.entries(patch.dictionary)) {
      if (!key) continue;
      if (typeof value !== "string") throw new TypeError("dictionary values must be strings");
      dict[key] = value;
    }
    current.dictionary = dict;
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const file = settingsPath(dataDir);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(current, null, 2) + "\n");
  fs.renameSync(tmp, file);
  return current;
}
