# OpenChamber TTS Extension Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Расширение OpenChamber, которое само ставит локальный русский TTS (Silero + Piper), даёт панель управления и полностью чистится при удалении.

**Architecture:** Расширение OpenChamber (`apiVersion: 1`) с панелью и локальным сервисом (`runtime: host`). Node-сервис живёт в `OPENCHAMBER_SERVICE_DATA_DIR`, ставит `uv`, Python 3.12 venv, зависимости и модели, запускает дочерний Python TTS-сервер на 127.0.0.1 и проксирует его состояние в панель через `host.serviceRequest`. Панель собрана через `@openchamber/sdk` + esbuild. При удалении хост удаляет каталог данных, при остановке сервис убивает дочерний процесс.

**Tech Stack:** Node ESM, `@openchamber/sdk` 2.7.0, esbuild, Python 3.12, torch/torchaudio, silero-models (torch.hub), piper-tts, soundfile, ffmpeg.

**Spec:** `docs/superpowers/specs/2026-12-30-openchamber-tts-design.md`

## Global Constraints

- macOS (arm64) first; no LaunchAgents, no writes outside extension data dir.
- Service contract: listen `127.0.0.1:OPENCHAMBER_SERVICE_PORT`, require `Authorization: Bearer OPENCHAMBER_SERVICE_TOKEN`, `GET /health` ready.
- Data dir: `process.env.OPENCHAMBER_SERVICE_DATA_DIR`; fallback `~/.config/openchamber/extension-data/openchamber-tts` only for local dev.
- TTS endpoints: `/health`, `/v1/models`, `/v1/audio/voices`, `/v1/audio/speech`; `response_format` `mp3`/`wav`.
- Russian text → Silero (`baya` default, plus `aidar`, `kseniya`, `xenia`, `eugene`); Latin words in Russian text transliterated to Cyrillic; pure English → Piper `en_US-lessac-medium`.
- Tests: `node --test` for Node, `pytest` for Python.

## Review Focus

- Текст только из эмодзи/разметки после нормализации → должен вернуться 400, а не падение сервера.
- Очень длинный ответ (десятки тысяч символов) → режется на куски, не превышает лимит Silero.
- Удаление/выключение расширения во время установки моделей → дочерние процессы и частичные файлы не остаются.
- Занятый или случайно выбранный порт → сервис находит свободный порт и переживает перезапуск.
- Спецсимволы в пользовательском словаре (регулярные выражения, `$`) → заменяются буквально.

---

### Task 1: Skeleton, manifest, service health, panel shell

**Files:**
- Create: `package.json`, `.gitignore`, `LICENSE`, `icon.svg`, `panel/index.html`, `panel/src/main.ts`, `panel/build.mjs`, `service/main.js`, `test/service.test.js`
- Test: `test/service.test.js`

**Interfaces:**
- Produces: `package.json` with `openchamber.contributes.panel` (`id: openchamber-tts`, `entry: panel/index.html`) and `service` (`entry: service/main.js`, `runtime: host`); service `GET /health` → `{ ok: true, phase }`.

- [ ] **Step 1:** Init git repo, write `package.json` (scripts: `build`, `test`), `.gitignore` (`node_modules`, `dist`, `__pycache__`, `.venv`), MIT `LICENSE`, simple `icon.svg`.
- [ ] **Step 2:** Write failing test `test/service.test.js` that spawns `service/main.js` with `OPENCHAMBER_SERVICE_PORT=0` (or free port), `OPENCHAMBER_SERVICE_TOKEN=test`, waits for `/health`, asserts 200 `{ ok: true }`, unauthorized request gets 401.
- [ ] **Step 3:** Implement `service/main.js`: HTTP server on `OPENCHAMBER_SERVICE_PORT`, bearer check, `/health` returns `{ ok: true, phase: "idle" }`; on `SIGTERM`/`SIGINT` close server and exit.
- [ ] **Step 4:** Run `node --test` → PASS.
- [ ] **Step 5:** Commit `chore: extension skeleton and service health`.

### Task 2: Python TTS server core

**Files:**
- Create: `python/tts_server.py`, `python/normalize.py`, `python/translit.py`, `python/requirements.txt`, `python/test_normalize.py`, `python/test_server.py`
- Test: `python/test_normalize.py`, `python/test_server.py`

**Interfaces:**
- Produces: `normalize.normalize(text: str) -> str`, `translit.translit_latin(text: str) -> str`, `translit.translit_word(word: str) -> str`; HTTP server endpoints and `POST /v1/audio/speech` accepting `{input, voice, response_format, speed}`.

- [ ] **Step 1:** Write failing pytest for `normalize`: dates (`31 декабря` → `тридцать первое декабря`), signed temperatures (`-3°C` → `минус три градусов`), times (`14:30`), decimals, percents, markdown/urls/emoji stripped, empty/emoji-only → `""`.
- [ ] **Step 2:** Implement `python/normalize.py` (port logic from `~/.local/share/oc-piper/server.py`) → tests pass.
- [ ] **Step 3:** Write failing pytest for `translit`: `API` → `апи`, `TTS` → `тэ тэ эс`, `OpenChamber` → `опенчеймбер`, `Whisper` → `виспер`, mixed sentence.
- [ ] **Step 4:** Implement `python/translit.py` with abbreviation dict + digraph/letter tables → tests pass.
- [ ] **Step 5:** Write failing pytest for server: `/health`, `/v1/audio/voices` lists voices, `/v1/audio/speech` with Russian text returns 200 mp3/wav, empty input returns 400, dictionary replacement is literal.
- [ ] **Step 6:** Implement `python/tts_server.py`: lazy Silero load, Piper English for no-Cyrillic text, translit for mixed, dictionary applied before normalize, long-text chunking ≤ 500 chars, speed via ffmpeg `atempo`, mp3 via ffmpeg, thread lock, `/health`, `/v1/models`, `/v1/audio/voices`, `/v1/audio/speech`. Tests that need models skip if unavailable.
- [ ] **Step 7:** Run `pytest -q` → PASS (model-dependent tests pass locally after models cached).
- [ ] **Step 8:** Commit `feat: python TTS server with normalization and transliteration`.

### Task 3: Node provisioning and child supervision

**Files:**
- Create: `service/provision.js`, `service/settings.js`, `service/logger.js`, `test/provision.test.js`
- Modify: `service/main.js`

**Interfaces:**
- Produces: `provision.ensureInstalled({dataDir, onProgress}) -> Promise<void>`, `provision.startServer({dataDir, settings}) -> Promise<{port, child}>`, `settings.read(dataDir)`, `settings.write(dataDir, patch)`; service endpoints `GET /state`, `POST /restart`, `POST /reinstall`, `GET /logs`, `GET/PUT /settings`, `POST /test`.

- [ ] **Step 1:** Write failing tests for settings round-trip (default `{voice:"baya", speed:1.0, dictionary:{}}`) and logger tail.
- [ ] **Step 2:** Implement `service/settings.js` and `service/logger.js` → tests pass.
- [ ] **Step 3:** Write failing tests for `provision` with a fake data dir and stubbed commands: detects missing `uv`, creates venv, writes marker `installed.json` only after all steps succeed, removes partial install on failure.
- [ ] **Step 4:** Implement `service/provision.js`: find or install `uv` into `dataDir/bin`, `uv venv --python 3.12 dataDir/venv`, `uv pip install -r python/requirements.txt`, download Silero via torch.hub and Piper voice `en_US-lessac-medium.onnx` into `dataDir/voices`, write `installed.json`; progress phases (`python`, `deps`, `models`, `ready`).
- [ ] **Step 5:** Modify `service/main.js`: on startup read settings, ensure installed (async), start Python child with env `TTS_PORT`/`TTS_DATA_DIR`, poll `/health`, expose state endpoints and proxy test; on `SIGTERM` kill child, wait, exit.
- [ ] **Step 6:** Run `node --test` → PASS.
- [ ] **Step 7:** Commit `feat: auto-provisioning and child process supervision`.

### Task 4: Panel UI

**Files:**
- Create: `panel/src/main.ts`, `panel/build.mjs` (esbuild bundle to `panel/main.js`), `panel/index.html`
- Modify: `package.json` (build script)

**Interfaces:**
- Consumes: service endpoints from Task 3 via `host.serviceRequest`; SDK from `@openchamber/sdk`.
- Produces: built `panel/main.js`.

- [ ] **Step 1:** Add dev deps `@openchamber/sdk@2.7.0`, `esbuild`, `typescript`, `@types/node`; write `panel/build.mjs`.
- [ ] **Step 2:** Implement panel: header status badge + progress bar; voice select; speed slider 0.7–1.5; dictionary textarea (JSON `word → replacement`) with save; test phrase input + Play button (calls `POST /test`); buttons Restart / Reinstall; logs `<pre>`; connection info block with URL `http://127.0.0.1:<port>/v1` and voice name + copy button.
- [ ] **Step 3:** Build `npm run build` → `panel/main.js` produced, no errors.
- [ ] **Step 4:** Commit `feat: extension panel`.

### Task 5: Lifecycle, cleanup, docs, install check

**Files:**
- Create: `README.md`, `test/cleanup.test.js`
- Modify: `service/main.js` (ensure no leftover child on shutdown/reinstall), `package.json` (version, repository fields)

**Interfaces:**
- Produces: documented install URL, permissions, settings values for OpenChamber Voice.

- [ ] **Step 1:** Write failing test: spawn service, start fake child process, send `SIGTERM`, assert child pid gone and data dir preserved; call reinstall endpoint and assert venv/models removed then recreated.
- [ ] **Step 2:** Implement missing cleanup/reinstall behavior → test passes.
- [ ] **Step 3:** Write `README.md`: что делает, установка из GitHub, разрешения, настройки OpenChamber (Custom, `http://127.0.0.1:<port>/v1`, voice `baya`), что удаляется при удалении, ограничения (macOS, только русский/английский).
- [ ] **Step 4:** Install extension locally in OpenChamber from folder; verify panel loads, Preview works, response is voiced; disable and remove; verify data dir gone and no stray python process.
- [ ] **Step 5:** Commit `docs: README and cleanup verification`.

## Execution

- Run Python tests: `cd python && pytest -q`
- Run Node tests: `npm test`
- Build panel: `npm run build`
- Local manual test: add `~/projects/non-work/openchamber-tts` via Settings → Extensions → Add folder.
