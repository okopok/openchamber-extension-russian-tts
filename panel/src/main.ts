import { connectHost } from "@openchamber/sdk";
import { applyHostReady } from "@openchamber/sdk/ui";

interface ServiceState {
  ok: boolean;
  phase: string;
  message: string;
  error: string | null;
  port: number | null;
  url: string | null;
  installed: boolean;
}

interface Settings {
  voice: string;
  speed: number;
  dictionary: Record<string, string>;
}

const VOICES: Array<{ id: string; label: string }> = [
  { id: "baya", label: "baya — женский" },
  { id: "aidar", label: "aidar — мужской" },
  { id: "kseniya", label: "kseniya — женский" },
  { id: "xenia", label: "xenia — женский" },
  { id: "eugene", label: "eugene — мужской" },
];

const SPEED_MIN = 0.7;
const SPEED_MAX = 1.5;
const SPEED_STEP = 0.05;

const host = connectHost();
const root = document.querySelector("#root") as HTMLElement;

let state: ServiceState | null = null;
let settings: Settings = { voice: "baya", speed: 1.0, dictionary: {} };
let settingsLoaded = false;
let stateError: string | null = null;
let lastLogs = "";
let logsLoading = false;
let testing = false;
let currentAudio: HTMLAudioElement | null = null;
let disposed = false;

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

async function api<T>(
  method: "GET" | "POST" | "PUT",
  path: string,
  body?: unknown,
): Promise<{ status: number; data: T | null }> {
  const res = await host.serviceRequest({
    method,
    path,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let data: T | null = null;
  try {
    data = res.body ? (JSON.parse(res.body) as T) : null;
  } catch {
    data = null;
  }
  return { status: res.status, data };
}

function toast(kind: "info" | "success" | "error", message: string): void {
  host.toast({ kind, message }).catch(() => {});
}

function phaseKind(phase: string): "ready" | "busy" | "error" {
  if (phase === "ready") return "ready";
  if (phase === "error") return "error";
  return "busy";
}

function phaseLabel(s: ServiceState | null): string {
  if (!s) return "Нет связи";
  if (s.phase === "ready") return "Работает";
  if (s.phase === "error") return "Ошибка";
  if (s.phase === "python" || s.phase === "deps" || s.phase === "models") return "Устанавливается";
  return "Запускается";
}

function progressPercent(s: ServiceState | null): number {
  if (!s) return 0;
  if (s.phase === "ready") return 100;
  if (s.phase === "error") return 0;
  if (s.phase === "python") return 20;
  if (s.phase === "deps") return 45;
  if (s.phase === "models") return 75;
  const msg = s.message.toLowerCase();
  if (msg.includes("tts server")) return 90;
  if (msg.includes("reinstall")) return 5;
  return 10;
}

function connectionUrl(s: ServiceState | null): string | null {
  if (!s || !s.port) return null;
  return `http://127.0.0.1:${s.port}/v1`;
}

async function copyText(text: string, label: string): Promise<void> {
  try {
    await host.writeClipboard(text);
    toast("success", `${label} скопирован`);
  } catch (error) {
    toast("error", `Не удалось скопировать: ${String((error as Error)?.message || error)}`);
  }
}

// ---------------------------------------------------------------- разметка

const wrap = el("div", "wrap");
const head = el("div", "head");
const title = el("div", "title", "Russian TTS");
const badge = el("span", "badge busy", "Запускается");
const headRight = el("div", "row");
const restartBtn = el("button", undefined, "Перезапустить");
const reinstallBtn = el("button", undefined, "Переустановить");
headRight.append(badge, restartBtn, reinstallBtn);
head.append(title, headRight);

const progressSlot = el("div");
const progressBar = el("div");
const progressTrack = el("div", "progress");
progressTrack.append(progressBar);
const progressText = el("div", "small muted");
progressSlot.append(progressTrack, progressText);

const errorBox = el("div", "error-text");

// Голос и скорость
const voiceCard = el("div", "card");
const voiceTitle = el("h2", undefined, "Голос и скорость");
const voiceLabel = el("label", "field");
const voiceLabelText = el("span", undefined, "Голос");
const voiceSelect = el("select");
for (const v of VOICES) {
  const opt = el("option", undefined, v.label);
  opt.value = v.id;
  voiceSelect.append(opt);
}
voiceLabel.append(voiceLabelText, voiceSelect);
const speedLabel = el("label", "field");
const speedLabelText = el("span", undefined, "Скорость: 1.00");
const speedInput = el("input");
speedInput.type = "range";
speedInput.min = String(SPEED_MIN);
speedInput.max = String(SPEED_MAX);
speedInput.step = String(SPEED_STEP);
speedInput.value = "1";
speedLabel.append(speedLabelText, speedInput);
voiceCard.append(voiceTitle, voiceLabel, speedLabel);

// Словарь
const dictCard = el("div", "card");
const dictTitle = el("h2", undefined, "Словарь произношений");
const dictHint = el("div", "small muted", 'JSON-объект: {"слово": "как произносить"}');
const dictArea = el("textarea");
dictArea.spellcheck = false;
dictArea.placeholder = '{\n  "API": "апи",\n  "TTS": "тэ тэ эс"\n}';
const dictRow = el("div", "row");
const dictSave = el("button", "primary", "Сохранить словарь");
const dictStatus = el("span", "small muted");
dictRow.append(dictSave, dictStatus);
dictCard.append(dictTitle, dictHint, dictArea, dictRow);

// Проверка
const testCard = el("div", "card");
const testTitle = el("h2", undefined, "Проверка голоса");
const testRow = el("div", "row");
const testInput = el("input");
testInput.type = "text";
testInput.placeholder = "Фраза для проверки";
testInput.value = "Проверка голоса";
testInput.style.flex = "1";
const testBtn = el("button", "primary", "Прослушать");
testRow.append(testInput, testBtn);
const testStatus = el("span", "small muted");
testCard.append(testTitle, testRow, testStatus);

// Подключение
const connCard = el("div", "card");
const connTitle = el("h2", undefined, "Подключение в OpenChamber");
const connHint = el(
  "div",
  "small muted",
  "Настройки → Голос (Voice): выберите Custom / OpenAI-совместимый сервер и укажите адрес и голос.",
);
const kv = el("div", "kv");
const urlKey = el("div", "k", "URL");
const urlVal = el("div", "v", "—");
const urlCopy = el("button", undefined, "Копировать");
const voiceKey = el("div", "k", "Голос");
const voiceVal = el("div", "v", "baya");
const voiceCopy = el("button", undefined, "Копировать");
kv.append(urlKey, urlVal, urlCopy, voiceKey, voiceVal, voiceCopy);
connCard.append(connTitle, connHint, kv);

// Логи
const logsCard = el("div", "card");
const logsTitle = el("h2", undefined, "Логи");
const logsPre = el("pre", "logs", "");
logsCard.append(logsTitle, logsPre);

wrap.append(head, progressSlot, errorBox, voiceCard, dictCard, testCard, connCard, logsCard);
root.replaceChildren(wrap);

// ---------------------------------------------------------------- обновление

function renderState(): void {
  const s = state;
  const kind = phaseKind(s?.phase ?? "starting");
  badge.className = `badge ${kind}`;
  badge.textContent = phaseLabel(s);

  const percent = progressPercent(s);
  progressBar.style.width = `${percent}%`;
  progressTrack.style.display = s?.phase === "ready" ? "none" : "";
  progressText.style.display = s?.phase === "ready" ? "none" : "";
  if (s) {
    const parts = [s.message, s.phase !== "starting" ? s.phase : ""].filter(Boolean);
    progressText.textContent = parts.join(" · ");
  } else {
    progressText.textContent = stateError ?? "Ожидание сервиса…";
  }

  const err = s?.error || (s?.phase === "error" ? s.message : null) || stateError;
  errorBox.textContent = err ?? "";
  errorBox.style.display = err ? "" : "none";

  const url = connectionUrl(s);
  urlVal.textContent = url ?? "—";
  urlCopy.disabled = !url;
  voiceVal.textContent = settings.voice;

  const busy = s?.phase !== "ready" && s?.phase !== "error";
  restartBtn.disabled = busy || !s?.installed;
  reinstallBtn.disabled = busy;
  testBtn.disabled = testing || s?.phase !== "ready";
  testBtn.textContent = testing ? "Генерирую…" : "Прослушать";
}

function renderSettings(): void {
  voiceSelect.value = settings.voice;
  if (!voiceSelect.value) {
    // Голос из настроек вне списка — показываем его отдельной опцией.
    const opt = el("option", undefined, settings.voice);
    opt.value = settings.voice;
    voiceSelect.append(opt);
    voiceSelect.value = settings.voice;
  }
  speedInput.value = String(settings.speed);
  speedLabelText.textContent = `Скорость: ${settings.speed.toFixed(2)}`;
  if (document.activeElement !== dictArea) {
    dictArea.value = JSON.stringify(settings.dictionary, null, 2);
  }
  voiceVal.textContent = settings.voice;
}

function renderLogs(): void {
  if (logsPre.textContent === lastLogs) return;
  logsPre.textContent = lastLogs;
  logsPre.scrollTop = logsPre.scrollHeight;
}

async function refreshState(): Promise<void> {
  try {
    const res = await api<ServiceState>("GET", "/state");
    if (res.status === 200 && res.data?.ok) {
      state = res.data;
      stateError = null;
    } else {
      stateError = (res.data as unknown as { error?: string })?.error ?? `HTTP ${res.status}`;
    }
  } catch (error) {
    stateError = String((error as Error)?.message || error);
  }
  if (!disposed) renderState();
}

async function loadSettings(): Promise<void> {
  try {
    const res = await api<{ ok: boolean; settings?: Settings }>("GET", "/settings");
    if (res.status === 200 && res.data?.ok && res.data.settings) {
      settings = res.data.settings;
      settingsLoaded = true;
      renderSettings();
    }
  } catch {
    // сервис ещё не поднят — попробуем на следующем цикле
  }
}

async function saveSettings(patch: Partial<Settings>, okMessage: string): Promise<boolean> {
  try {
    const res = await api<{ ok: boolean; settings?: Settings; error?: string }>("PUT", "/settings", patch);
    if (res.status === 200 && res.data?.ok && res.data.settings) {
      settings = res.data.settings;
      renderSettings();
      toast("success", okMessage);
      return true;
    }
    toast("error", res.data?.error ?? `Ошибка сохранения (HTTP ${res.status})`);
  } catch (error) {
    toast("error", String((error as Error)?.message || error));
  }
  return false;
}

async function refreshLogs(): Promise<void> {
  if (logsLoading) return;
  logsLoading = true;
  try {
    const res = await api<{ ok: boolean; lines?: string[] }>("GET", "/logs", undefined);
    if (res.status === 200 && res.data?.ok && Array.isArray(res.data.lines)) {
      lastLogs = res.data.lines.join("\n");
      renderLogs();
    }
  } catch {
    // игнорируем, логи обновятся на следующем цикле
  } finally {
    logsLoading = false;
  }
}

// ---------------------------------------------------------------- события

voiceSelect.addEventListener("change", () => {
  void saveSettings({ voice: voiceSelect.value }, "Голос сохранён");
});

speedInput.addEventListener("input", () => {
  speedLabelText.textContent = `Скорость: ${Number(speedInput.value).toFixed(2)}`;
});

speedInput.addEventListener("change", () => {
  const speed = Number(speedInput.value);
  void saveSettings({ speed }, "Скорость сохранена");
});

dictSave.addEventListener("click", async () => {
  let parsed: unknown;
  try {
    const raw = dictArea.value.trim();
    parsed = raw ? JSON.parse(raw) : {};
  } catch (error) {
    dictStatus.className = "small error-text";
    dictStatus.textContent = `Неверный JSON: ${(error as Error).message}`;
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    dictStatus.className = "small error-text";
    dictStatus.textContent = "Нужен JSON-объект вида {\"слово\": \"замена\"}";
    return;
  }
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (!k) {
      dictStatus.className = "small error-text";
      dictStatus.textContent = "Ключи словаря не могут быть пустыми";
      return;
    }
    if (typeof v !== "string") {
      dictStatus.className = "small error-text";
      dictStatus.textContent = `Значение для «${k}» должно быть строкой`;
      return;
    }
  }
  dictStatus.className = "small muted";
  dictStatus.textContent = "Сохранение…";
  const ok = await saveSettings({ dictionary: parsed as Record<string, string> }, "Словарь сохранён");
  dictStatus.textContent = ok ? "Сохранено" : "";
  if (!ok) {
    dictStatus.className = "small error-text";
    dictStatus.textContent = "Не удалось сохранить";
  }
});

testBtn.addEventListener("click", async () => {
  if (testing) return;
  const phrase = testInput.value.trim();
  if (!phrase) {
    testStatus.className = "small error-text";
    testStatus.textContent = "Введите фразу";
    return;
  }
  testing = true;
  testStatus.className = "small muted";
  testStatus.textContent = "Генерирую…";
  renderState();
  try {
    const res = await api<{ ok?: boolean; audio?: string; contentType?: string; error?: string }>("POST", "/test", {
      input: phrase,
      voice: settings.voice,
      speed: settings.speed,
      response_format: "mp3",
      encoding: "base64",
    });
    if (res.status !== 200 || !res.data?.ok || !res.data.audio) {
      const msg = res.data?.error ?? `HTTP ${res.status}`;
      testStatus.className = "small error-text";
      testStatus.textContent = `Ошибка: ${msg}`;
      return;
    }
    if (currentAudio) {
      currentAudio.pause();
      currentAudio = null;
    }
    const audio = new Audio(`data:${res.data.contentType || "audio/mpeg"};base64,${res.data.audio}`);
    currentAudio = audio;
    testStatus.className = "small muted";
    testStatus.textContent = "Воспроизведение…";
    audio.addEventListener("ended", () => {
      if (currentAudio === audio) {
        testStatus.textContent = "Готово";
      }
    });
    audio.addEventListener("error", () => {
      testStatus.className = "small error-text";
      testStatus.textContent = "Не удалось воспроизвести аудио";
    });
    await audio.play().catch(() => {
      testStatus.className = "small error-text";
      testStatus.textContent = "Браузер заблокировал воспроизведение";
    });
  } catch (error) {
    testStatus.className = "small error-text";
    testStatus.textContent = `Ошибка: ${String((error as Error)?.message || error)}`;
  } finally {
    testing = false;
    renderState();
  }
});

restartBtn.addEventListener("click", async () => {
  restartBtn.disabled = true;
  try {
    const res = await api<{ ok: boolean; error?: string }>("POST", "/restart");
    if (res.status === 200 && res.data?.ok) {
      toast("success", "Сервер перезапущен");
    } else {
      toast("error", `Не удалось перезапустить: ${res.data?.error ?? `HTTP ${res.status}`}`);
    }
  } catch (error) {
    toast("error", String((error as Error)?.message || error));
  }
  await refreshState();
  void refreshLogs();
});

reinstallBtn.addEventListener("click", async () => {
  reinstallBtn.disabled = true;
  try {
    const res = await api<{ ok: boolean; error?: string }>("POST", "/reinstall");
    if (res.status === 202 || res.status === 200) {
      toast("info", "Переустановка запущена");
    } else {
      toast("error", `Не удалось переустановить: ${res.data?.error ?? `HTTP ${res.status}`}`);
    }
  } catch (error) {
    toast("error", String((error as Error)?.message || error));
  }
  await refreshState();
  void refreshLogs();
});

urlCopy.addEventListener("click", () => {
  const url = connectionUrl(state);
  if (url) void copyText(url, "URL");
});

voiceCopy.addEventListener("click", () => {
  void copyText(settings.voice, "Голос");
});

// ---------------------------------------------------------------- запуск

function boot(): void {
  renderState();
  void loadSettings().then(() => {
    if (!settingsLoaded) {
      // Сервис мог ещё не ответить — повторим, когда поднимется.
      setTimeout(() => {
        if (!disposed && !settingsLoaded) void loadSettings();
      }, 1000);
    }
  });
  void refreshState();
  void refreshLogs();
  setInterval(() => {
    if (document.hidden) return;
    void refreshState();
    if (!settingsLoaded) void loadSettings();
  }, 1000);
  setInterval(() => {
    if (document.hidden) return;
    void refreshLogs();
  }, 2000);
  window.addEventListener("beforeunload", () => {
    disposed = true;
    currentAudio?.pause();
  });
}

let mounted = false;
host.onReady((ctx) => {
  applyHostReady(ctx, document.documentElement);
  if (mounted) return;
  mounted = true;
  if (root.firstChild !== wrap) root.replaceChildren(wrap);
  boot();
});
setTimeout(() => {
  if (!mounted && root.firstChild === wrap) {
    root.replaceChildren(el("div", "empty", "Откройте панель Russian TTS из OpenChamber, чтобы управлять озвучкой."));
  }
}, 1500);
