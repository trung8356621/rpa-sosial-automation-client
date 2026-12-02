import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { waitForRendererReady, READY_MARKER } from "../scripts/lib/renderer-ready.mjs";

test("waitForRendererReady treats PID-alive alone as not ready until marker", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "rpa-ready-"));
  const logPath = path.join(dir, "client.log");
  try {
    let alive = true;
    const result = await waitForRendererReady({
      id: "client-T",
      pid: 12345,
      clientLogPath: logPath,
      timeoutMs: 400,
      pollMs: 50,
      isPidAlive: () => alive,
      sleepFn: async () => undefined,
      now: (() => {
        let t = 0;
        return () => {
          t += 100;
          return t;
        };
      })(),
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "RENDERER_READY_TIMEOUT");
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("waitForRendererReady passes on RENDERER_DID_FINISH_LOAD", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "rpa-ready-"));
  const logPath = path.join(dir, "client.log");
  await mkdir(dir, { recursive: true });
  await writeFile(logPath, `RPA Client starting\n${READY_MARKER}\n`, "utf8");
  try {
    const result = await waitForRendererReady({
      id: "client-T",
      pid: 12345,
      clientLogPath: logPath,
      timeoutMs: 1000,
      pollMs: 10,
      isPidAlive: () => true,
      sleepFn: async () => undefined,
    });
    assert.equal(result.ok, true);
    assert.equal(result.code, "RENDERER_READY");
    assert.equal(result.sawMainStart, true);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("waitForRendererReady fails when process exits before marker", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "rpa-ready-"));
  const logPath = path.join(dir, "client.log");
  try {
    const result = await waitForRendererReady({
      id: "client-T",
      pid: 12345,
      clientLogPath: logPath,
      timeoutMs: 1000,
      isPidAlive: () => false,
      sleepFn: async () => undefined,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "PROCESS_EXITED");
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("waitForRendererReady fails on RENDERER_DID_FAIL_LOAD", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "rpa-ready-"));
  const logPath = path.join(dir, "client.log");
  await writeFile(logPath, "RENDERER_DID_FAIL_LOAD errorCode=-6\n", "utf8");
  try {
    const result = await waitForRendererReady({
      id: "client-T",
      pid: 12345,
      clientLogPath: logPath,
      timeoutMs: 1000,
      isPidAlive: () => true,
      sleepFn: async () => undefined,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "RENDERER_DID_FAIL_LOAD");
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});
