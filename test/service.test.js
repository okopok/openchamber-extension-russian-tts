import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const serviceEntry = path.join(root, "service", "main.js");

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

async function waitForHealth(url, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { headers: { authorization: "Bearer test" } });
      if (res.ok) return res;
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`service did not become healthy: ${lastError?.message ?? "timeout"}`);
}

test("service health and auth", async (t) => {
  const port = await freePort();
  const child = spawn(process.execPath, [serviceEntry], {
    env: {
      ...process.env,
      OPENCHAMBER_SERVICE_PORT: String(port),
      OPENCHAMBER_SERVICE_TOKEN: "test",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });

  const base = `http://127.0.0.1:${port}`;
  const res = await waitForHealth(`${base}/health`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, phase: "idle" });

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
  const port = await freePort();
  const env = { ...process.env, OPENCHAMBER_SERVICE_PORT: String(port) };
  delete env.OPENCHAMBER_SERVICE_TOKEN;
  const child = spawn(process.execPath, [serviceEntry], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });

  const base = `http://127.0.0.1:${port}`;
  await new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const poll = async () => {
      try {
        const res = await fetch(`${base}/health`);
        resolve(res.status);
      } catch (error) {
        if (Date.now() > deadline) reject(error);
        else setTimeout(poll, 50);
      }
    };
    poll();
  });

  const noAuth = await fetch(`${base}/health`);
  assert.equal(noAuth.status, 401);
  const emptyBearer = await fetch(`${base}/health`, {
    headers: { authorization: "Bearer " },
  });
  assert.equal(emptyBearer.status, 401);

  child.kill("SIGTERM");
  await new Promise((resolve) => child.once("exit", resolve));
});
