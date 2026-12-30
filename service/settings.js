import fs from "node:fs";
import path from "node:path";

export const DEFAULT_DICTIONARY = Object.freeze({
  OpenChamber: "опенчеймбер",
  OpenCode: "опенкод",
  GitHub: "гитхаб",
  GitLab: "гитлаб",
  OpenAI: "опен эй ай",
  API: "апи",
  CLI: "си эл ай",
  TTS: "тэ тэ эс",
  STT: "эс тэ тэ",
  LLM: "эл эл эм",
  AI: "эй ай",
  ML: "эм эл",
  UI: "ю ай",
  UX: "ю икс",
  URL: "урл",
  HTTP: "эйч ти ти пи",
  HTTPS: "эйч ти ти пи эс",
  SSH: "эс эс эйч",
  MCP: "эм си пи",
  VPN: "вэ пэ эн",
  JSON: "джейсон",
  SQL: "эс кю эл",
  HTML: "эйч ти эм эл",
  CSS: "си эс эс",
  JS: "джей эс",
  TS: "ти эс",
  PR: "пи ар",
  MR: "эм ар",
  CI: "си ай",
  CD: "си ди",
  "CI/CD": "си ай си ди",
  PDF: "пэ дэ эф",
  ID: "ай ди",
  OK: "окей",
  FAQ: "фак",
  README: "ридми",
  macOS: "макос",
  iOS: "ай ос",
  iPhone: "айфон",
  ChatGPT: "чат гэ пэ тэ",
  Docker: "докер",
  Linux: "линукс",
  Windows: "виндоус",
  Python: "пайтон",
  "Node.js": "ноуд джей эс",
  npm: "эн пи эм",
  bug: "баг",
  fix: "фикс",
  push: "пуш",
  pull: "пул",
  commit: "коммит",
  merge: "мёрдж",
  branch: "брэнч",
  release: "релиз",
  deploy: "деплой",
  build: "билд",
  frontend: "фронтенд",
  backend: "бэкенд",
  check: "чек",
  email: "имейл",
  wifi: "вайфай",
  prompt: "промпт",
  token: "токен",
  agent: "агент",
  skill: "скилл",
});

export const DEFAULT_SETTINGS = Object.freeze({
  voice: "baya",
  speed: 1.0,
  dictionary: DEFAULT_DICTIONARY,
});

function defaults() {
  return { voice: DEFAULT_SETTINGS.voice, speed: DEFAULT_SETTINGS.speed, dictionary: { ...DEFAULT_DICTIONARY } };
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
    out.dictionary = {};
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
