import { existsSync, readFileSync } from "node:fs";

export const READY_MARKER = "RENDERER_DID_FINISH_LOAD";
export const FAIL_MARKERS = ["RENDERER_DID_FAIL_LOAD", "RENDERER_PROCESS_GONE"];
export const DEFAULT_READY_TIMEOUT_MS = 30_000;

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Wait until main log shows renderer finished loading, or fail clearly.
 * PID alive alone is NOT treated as UI ready.
 *
 * @param {{
 *   id: string,
 *   pid: number,
 *   clientLogPath: string,
 *   timeoutMs: number,
 *   isPidAlive: (pid: number) => boolean,
 *   now?: () => number,
 *   sleepFn?: (ms: number) => Promise<void>,
 *   pollMs?: number,
 * }} opts
 */
export async function waitForRendererReady(opts) {
  const {
    id,
    pid,
    clientLogPath,
    timeoutMs,
    isPidAlive,
    now = () => Date.now(),
    sleepFn = sleep,
    pollMs = 250,
  } = opts;
  const started = now();
  let sawMainStart = false;
  while (now() - started < timeoutMs) {
    if (!isPidAlive(pid)) {
      return {
        ok: false,
        code: "PROCESS_EXITED",
        message: `${id} process exited before renderer ready. Check ${clientLogPath} and console.log`,
        sawMainStart,
      };
    }
    if (existsSync(clientLogPath)) {
      const text = readFileSync(clientLogPath, "utf8");
      if (text.includes("RPA Client starting")) sawMainStart = true;
      for (const marker of FAIL_MARKERS) {
        if (text.includes(marker)) {
          return {
            ok: false,
            code: marker,
            message: `${id} renderer failure marker ${marker} in ${clientLogPath}`,
            sawMainStart,
          };
        }
      }
      if (text.includes(READY_MARKER)) {
        return {
          ok: true,
          code: "RENDERER_READY",
          message: `${id} renderer did-finish-load`,
          sawMainStart,
          elapsedMs: now() - started,
        };
      }
    }
    await sleepFn(pollMs);
  }
  return {
    ok: false,
    code: "RENDERER_READY_TIMEOUT",
    message:
      `${id} timed out after ${timeoutMs}ms waiting for ${READY_MARKER}. ` +
      `Process may still be alive (PID ${pid}) but UI is not confirmed ready. ` +
      `Check ${clientLogPath}. Optional QA-only Chromium flags: --electron-arg=--disable-gpu ` +
      `(do not bake into production).`,
    sawMainStart,
  };
}
