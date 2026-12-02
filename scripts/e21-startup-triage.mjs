#!/usr/bin/env node
/**
 * E21 startup triage — four Electron flag configs with Client-A already running.
 * Does NOT bake --disable-gpu into production defaults.
 */
import { spawn, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { waitForRendererReady, sleep } from "./lib/renderer-ready.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const instancesRoot = path.join(projectRoot, ".local", "instances");
const evidenceRoot =
  process.env.E21_EVIDENCE_DIR ||
  path.resolve(projectRoot, "..", "..", "RPA-Master-Workspace", "evidence", "e21", "startup-triage");

const CONFIGS = [
  { id: "client-T1", label: "no-extra-flags", electronArgs: [] },
  { id: "client-T2", label: "disable-gpu-only", electronArgs: ["--disable-gpu"] },
  { id: "client-T3", label: "force-renderer-accessibility-only", electronArgs: ["--force-renderer-accessibility"] },
  { id: "client-T4", label: "both-flags", electronArgs: ["--disable-gpu", "--force-renderer-accessibility"] },
];

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function resolveElectronExe() {
  if (process.platform === "win32") {
    const exe = path.join(projectRoot, "node_modules", "electron", "dist", "electron.exe");
    if (existsSync(exe)) return exe;
  }
  return path.join(projectRoot, "node_modules", ".bin", process.platform === "win32" ? "electron.cmd" : "electron");
}

function instanceDir(id) {
  return path.join(instancesRoot, id);
}

function stopInstance(id) {
  const lock = path.join(instanceDir(id), "instance.lock");
  const runner = path.join(instanceDir(id), "runner.json");
  for (const f of [lock, runner]) {
    if (!existsSync(f)) continue;
    try {
      const j = JSON.parse(readFileSync(f, "utf8"));
      if (isPidAlive(j.pid)) {
        try {
          process.kill(j.pid);
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }
}

async function ensureStopped(id) {
  stopInstance(id);
  await sleep(800);
  stopInstance(id);
}

function ensureARunning() {
  const aLock = path.join(instancesRoot, "client-A", "instance.lock");
  const aRunner = path.join(instancesRoot, "client-A", "runner.json");
  let pid = null;
  for (const f of [aLock, aRunner]) {
    if (!existsSync(f)) continue;
    try {
      const j = JSON.parse(readFileSync(f, "utf8"));
      if (isPidAlive(j.pid)) pid = j.pid;
    } catch {
      /* ignore */
    }
  }
  if (pid) return { ok: true, pid, note: "client-A already running" };

  // Start A via multi-instance helper (no extra GPU flags).
  console.log("Starting baseline client-A (no extra flags)...");
  execFileSync(process.execPath, [path.join(projectRoot, "scripts", "multi-instance.mjs"), "create", "client-A", "--socket=0", "--claim=0"], {
    cwd: projectRoot,
    stdio: "inherit",
  });
  execFileSync(
    process.execPath,
    [path.join(projectRoot, "scripts", "multi-instance.mjs"), "start", "client-A", "--socket=0", "--claim=0", "--ready-timeout-ms=45000"],
    { cwd: projectRoot, stdio: "inherit" }
  );
  const j = JSON.parse(readFileSync(aRunner, "utf8"));
  return { ok: true, pid: j.pid, note: "client-A started by triage" };
}

async function runOne(config, readyTimeoutMs) {
  const { id, label, electronArgs } = config;
  await ensureStopped(id);
  const dir = instanceDir(id);
  if (existsSync(dir)) {
    rmSync(dir, { recursive: true, force: true });
  }
  mkdirSync(path.join(dir, "logs"), { recursive: true });
  writeFileSync(
    path.join(dir, "instance.json"),
    JSON.stringify({ instanceId: id, socketEnabled: false, claimEnabled: false, electronArgs }, null, 2) + "\n",
    "utf8"
  );

  const clientLog = path.join(dir, "logs", "client.log");
  const consoleLog = path.join(dir, "logs", "console.log");
  writeFileSync(clientLog, "", "utf8");
  const outFd = openSync(consoleLog, "a");
  const exe = resolveElectronExe();
  const spawnArgs = [...electronArgs, ".", `--instance=${id}`];
  const startedAt = new Date().toISOString();
  const child = spawn(exe, spawnArgs, {
    cwd: projectRoot,
    detached: true,
    stdio: ["ignore", outFd, outFd],
    env: {
      ...process.env,
      RPA_DEV_INSTANCE: id,
      RPA_CAMPAIGN_CLAIM: "0",
      RPA_KEEPALIVE_SOCKET_ENABLE: "0",
    },
  });
  child.unref();
  closeSync(outFd);
  writeFileSync(
    path.join(dir, "runner.json"),
    JSON.stringify({ instanceId: id, pid: child.pid, electronArgs, startedAt }, null, 2),
    "utf8"
  );

  await sleep(400);
  const ready = await waitForRendererReady({
    id,
    pid: child.pid,
    clientLogPath: clientLog,
    timeoutMs: readyTimeoutMs,
    isPidAlive,
  });

  const logTail = existsSync(clientLog)
    ? readFileSync(clientLog, "utf8").trimEnd().split(/\r?\n/).slice(-40).join("\n")
    : "";
  const consoleTail = existsSync(consoleLog)
    ? readFileSync(consoleLog, "utf8").trimEnd().split(/\r?\n/).slice(-40).join("\n")
    : "";

  const result = {
    id,
    label,
    electronArgs,
    pid: child.pid,
    pidAliveAfterWait: isPidAlive(child.pid),
    ready,
    startedAt,
    finishedAt: new Date().toISOString(),
    clientLogTail: logTail,
    consoleLogTail: consoleTail,
  };

  // Stop triage instance to free GPU/resources before next config.
  await ensureStopped(id);
  return result;
}

async function main() {
  mkdirSync(evidenceRoot, { recursive: true });
  const readyTimeoutMs = Number(process.env.E21_READY_TIMEOUT_MS || 45000);
  const baselineA = ensureARunning();
  const results = [];
  for (const cfg of CONFIGS) {
    console.log(`\n=== Triage ${cfg.id} (${cfg.label}) args=${JSON.stringify(cfg.electronArgs)} ===`);
    const r = await runOne(cfg, readyTimeoutMs);
    results.push(r);
    console.log(`  ready.ok=${r.ready.ok} code=${r.ready.code} pidAlive=${r.pidAliveAfterWait}`);
  }

  const summary = {
    capturedAt: new Date().toISOString(),
    baselineClientA: baselineA,
    readyTimeoutMs,
    note:
      "did-finish-load proves document load, not painted UI. Blank white/black window with READY_MARKER still needs visual/accessibility confirmation.",
    results,
    classificationHints: {
      helperOnly: "If marker never appears but process lives → readiness wait must fail (fixed). If marker appears and UI blank → not helper false-positive alone.",
      gpuEnv: "If only configs with --disable-gpu get READY + usable UI while no-flag fails → GPU/driver/env under multi-instance.",
      accessibilityOnly: "If only --force-renderer-accessibility changes outcome → a11y/devtools path, not generic GPU.",
      product: "If all four fail or crash with RENDERER_PROCESS_GONE / DID_FAIL_LOAD → investigate product startup.",
    },
  };

  const outFile = path.join(evidenceRoot, `triage-${Date.now()}.json`);
  writeFileSync(outFile, JSON.stringify(summary, null, 2) + "\n", "utf8");
  writeFileSync(path.join(evidenceRoot, "latest.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
  console.log(`\nWrote ${outFile}`);
  const passCount = results.filter((r) => r.ready.ok).length;
  console.log(`Ready ${passCount}/${results.length}`);
  process.exit(0);
}

await main();
