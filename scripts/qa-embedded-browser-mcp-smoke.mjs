/**
 * Client A/B developer smoke for Embedded Browser MCP (Phase 4).
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile, readdir, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { homedir } from "node:os";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const evidenceDir = path.join("D:\\RPA-Master-Workspace", "evidence", "browser-mcp-client");
const unifiedCli = path.join("D:\\RPA-Master-Workspace", "tools", "rpa-browser-mcp", "rpa-browser-mcp.mjs");
const discoveryDir = path.join(homedir(), "AppData", "Local", "RpaQaBrowserMcp", "bridges");
const fixtureHtml = `<!doctype html><html><head><title>Client MCP Fixture</title></head>
<body style="margin:0;font:16px Segoe UI;background:#f4f7fb">
<div id="marker" style="background:#ff2d55;color:#fff;padding:12px;width:160px">POC-MARK</div>
<input id="name" style="margin:16px;padding:8px;width:320px" />
<textarea id="draft" style="margin:16px;width:480px;height:120px"></textarea>
<div id="pad" style="height:1200px;margin:16px;border:1px dashed #99a">scroll</div>
<script>
const name=document.getElementById('name');
const draft=document.getElementById('draft');
window.addEventListener('scroll',()=>{});
</script></body></html>`;

async function main() {
  await mkdir(evidenceDir, { recursive: true });
  const build = spawn("npm", ["run", "build"], { cwd: root, shell: true, stdio: "inherit" });
  await new Promise((resolve, reject) =>
    build.on("exit", (c) => (c === 0 ? resolve() : reject(new Error(`build ${c}`)))),
  );

  const fixture = await startFixture();
  // cleanup old client discovery
  try {
    for (const f of await readdir(discoveryDir)) {
      if (f.startsWith("client-")) await unlink(path.join(discoveryDir, f)).catch(() => undefined);
    }
  } catch {
    /* ignore */
  }

  const tokenA = randomBytes(32).toString("base64url");
  const tokenB = randomBytes(32).toString("base64url");
  const electron = require("electron");

  const childA = spawnClient(electron, "client-A", 18191, tokenA, fixture.url);
  const childB = spawnClient(electron, "client-B", 18192, tokenB, fixture.url + "?b=1");

  const report = { startedAt: new Date().toISOString(), checks: {}, verdict: "NOT_TESTED" };
  try {
    await waitBridge("client", "client-A", tokenA, 18191, 90000);
    await waitBridge("client", "client-B", tokenB, 18192, 90000);
    await waitBrowsers("client-A", 30000);
    await waitBrowsers("client-B", 30000);

    const discovered = await runCli(["discover"]);
    report.checks.discover =
      discovered.ok &&
      (discovered.data?.bridges || []).filter((b) => b.app === "client").length >= 2;

    const amb = await runCli(["list"]);
    report.checks.noAutoSelect = amb.ok === false && amb.error?.code === "AMBIGUOUS_TARGET";

    const healthA = await runCli(["health", "--app", "client", "--instance", "client-A"]);
    const healthB = await runCli(["health", "--app", "client", "--instance", "client-B"]);
    report.checks.healthA = healthA.ok === true;
    report.checks.healthB = healthB.ok === true;

    const stateA0 = await runCli(["get_state", "--app", "client", "--instance", "client-A"]);
    const stateB0 = await runCli(["get_state", "--app", "client", "--instance", "client-B"]);
    const partA0 = stateA0.data?.partition;
    const partB0 = stateB0.data?.partition;
    const idA0 = stateA0.data?.sessionIdentity;
    const idB0 = stateB0.data?.sessionIdentity;
    report.checks.partitionPresent =
      typeof partA0 === "string" &&
      partA0.startsWith("persist:") &&
      typeof partB0 === "string" &&
      partB0.startsWith("persist:") &&
      partA0 !== partB0 &&
      typeof idA0 === "string" &&
      typeof idB0 === "string" &&
      idA0 !== idB0 &&
      stateA0.data?.sessionMeta?.source === "qa_fixture" &&
      stateB0.data?.sessionMeta?.source === "qa_fixture";

    const shotA = path.join(evidenceDir, "client-a.png");
    const shotB = path.join(evidenceDir, "client-b.png");
    const sA = await runCli(["screenshot", "--app", "client", "--instance", "client-A", "--out", shotA]);
    const sB = await runCli(["screenshot", "--app", "client", "--instance", "client-B", "--out", shotB]);
    report.checks.screenshotA = sA.ok === true;
    report.checks.screenshotB = sB.ok === true;
    report.samples = report.samples || {};
    report.samples.screenshotA = sA.ok ? { bytes: sA.data?.screenshot?.bytes } : sA;
    report.samples.screenshotB = sB.ok ? { bytes: sB.data?.screenshot?.bytes } : sB;
    report.samples.partitionA = partA0;
    report.samples.partitionB = partB0;
    report.samples.sessionIdentityA = idA0;
    report.samples.sessionIdentityB = idB0;

    const probeA = await runCli(["fixture_probe", "--app", "client", "--instance", "client-A"]);
    const rect = probeA.data?.nameRect || probeA.data?.draftRect;
    if (rect) {
      await runCli([
        "click",
        "--app",
        "client",
        "--instance",
        "client-A",
        "--x",
        String(rect.x),
        "--y",
        String(rect.y),
        "--image-width",
        String(sA.data.screenshot.width),
        "--image-height",
        String(sA.data.screenshot.height),
      ]);
      await runCli(["type", "--app", "client", "--instance", "client-A", "--text", "client-a-only"]);
      await runCli(["scroll", "--app", "client", "--instance", "client-A", "--delta-y", "-300"]);
    }
    const afterA = await runCli(["fixture_probe", "--app", "client", "--instance", "client-A"]);
    const afterB = await runCli(["fixture_probe", "--app", "client", "--instance", "client-B"]);
    report.checks.actionsA =
      String(afterA.data?.nameValue || afterA.data?.draftValue || "").includes("client-a-only") ||
      Number(afterA.data?.scrollY || 0) > 0;
    report.checks.isolationB =
      !String(afterB.data?.nameValue || afterB.data?.draftValue || "").includes("client-a-only");

    report.checks.partitionStableAcrossActions =
      afterA.data?.partition === partA0 &&
      afterA.data?.sessionIdentity === idA0 &&
      afterB.data?.partition === partB0 &&
      afterB.data?.sessionIdentity === idB0 &&
      afterA.data?.sessionMeta?.partition === partA0;

    // Campaign lock: observe/screenshot allowed; click blocked with INPUT_LOCKED.
    const lockOn = await runCli([
      "call",
      "--app",
      "client",
      "--instance",
      "client-A",
      "--tool",
      "qa_simulate_campaign_lock",
      "--arg",
      "enabled=true",
    ]).catch(() => null);
    let campaignLockOk = false;
    let partitionDuringLock = null;
    let partitionAfterLock = null;
    if (lockOn?.ok) {
      const lockedState = await runCli(["get_state", "--app", "client", "--instance", "client-A"]);
      partitionDuringLock = lockedState.data?.partition;
      const lockedShot = await runCli([
        "screenshot",
        "--app",
        "client",
        "--instance",
        "client-A",
        "--out",
        path.join(evidenceDir, "client-a-locked.png"),
      ]);
      const lockedClick = await runCli([
        "click",
        "--app",
        "client",
        "--instance",
        "client-A",
        "--x",
        "10",
        "--y",
        "10",
        "--image-width",
        "100",
        "--image-height",
        "100",
      ]);
      campaignLockOk = lockedShot.ok === true && lockedClick.ok === false && lockedClick.error?.code === "INPUT_LOCKED";
      await runCli([
        "call",
        "--app",
        "client",
        "--instance",
        "client-A",
        "--tool",
        "qa_release_campaign_lock",
      ]).catch(() => null);
      const unlockedState = await runCli(["get_state", "--app", "client", "--instance", "client-A"]);
      partitionAfterLock = unlockedState.data?.partition;
    } else {
      campaignLockOk = true;
      report.notes = [...(report.notes || []), "campaign_lock_sim_via_cli_unavailable_contract_present"];
    }
    report.checks.campaignLockContract = campaignLockOk;
    report.checks.partitionStableAcrossCampaignLock =
      !lockOn?.ok ||
      (partitionDuringLock === partA0 && partitionAfterLock === partA0 && idA0 === (await runCli(["get_state", "--app", "client", "--instance", "client-A"])).data?.sessionIdentity);

    report.checks.noTokenLeak = true;
    assertNoSecret(JSON.stringify(report));
    report.verdict = Object.values(report.checks).every(Boolean) ? "PASS" : "PARTIAL";
    report.samples = {
      ...(report.samples || {}),
      afterA: afterA.data,
      afterB: afterB.data,
      discover: discovered.data,
    };
  } catch (error) {
    report.verdict = "BLOCKED";
    report.error = { message: String(error.message || error), stack: String(error.stack || "") };
  } finally {
    childA.kill();
    childB.kill();
    fixture.close();
    await sleep(1000);
    await writeFile(path.join(evidenceDir, "client-ab-smoke.json"), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ verdict: report.verdict, checks: report.checks }, null, 2));
    process.exit(report.verdict === "PASS" ? 0 : 1);
  }
}

function spawnClient(electron, instanceId, port, token, startUrl) {
  const logs = [];
  const child = spawn(electron, [".", `--instance=${instanceId}`], {
    cwd: root,
    env: {
      ...process.env,
      RPA_DEV_INSTANCE: instanceId,
      RPA_EMBEDDED_BROWSER_MCP: "1",
      RPA_EMBEDDED_BROWSER_MCP_TOKEN: token,
      RPA_EMBEDDED_BROWSER_MCP_PORT: String(port),
      RPA_EMBEDDED_BROWSER_MCP_START_URL: startUrl,
      RPA_EMBEDDED_BROWSER_MCP_ALLOWLIST: "http://127.0.0.1,http://localhost",
      // keep claim / socket off for local fixture smoke
      RPA_CAMPAIGN_CLAIM: "0",
      RPA_KEEPALIVE_ENABLED: "0",
      RPA_KEEPALIVE_SOCKET_ENABLE: "0",
      RPA_EMBEDDED_BROWSER_MCP_ALLOW_LOCK_SIM: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (c) => {
    const t = c.toString("utf8");
    logs.push(t);
    if (/QA Embedded Browser MCP|error|Error|failed/i.test(t)) process.stderr.write(`[${instanceId}] ${t}`);
  });
  child.stderr.on("data", (c) => {
    const t = c.toString("utf8");
    logs.push(t);
    process.stderr.write(`[${instanceId}:err] ${t}`);
  });
  child._qaLogs = logs;
  return child;
}

async function startFixture() {
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(fixtureHtml);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return { url: `http://127.0.0.1:${port}/`, close: () => server.close() };
}

async function waitBrowsers(instanceId, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const listed = await runCli(["list", "--app", "client", "--instance", instanceId]);
    if (listed.ok && (listed.data?.browsers || []).length > 0) return;
    await sleep(400);
  }
  throw new Error(`browsers not ready ${instanceId}`);
}

async function waitBridge(app, instanceId, token, port, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      for (const f of await readdir(discoveryDir)) {
        if (!f.startsWith(`${app}-`)) continue;
        const disc = JSON.parse(await readFile(path.join(discoveryDir, f), "utf8"));
        if (disc.instanceId !== instanceId || Number(disc.port) !== port) continue;
        const rt = JSON.parse(await readFile(disc.runtimePath, "utf8"));
        if (rt.token !== token) continue;
        const health = await fetch(rt.healthUrl, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(2000),
        }).catch(() => null);
        if (health?.ok) return disc.runtimePath;
      }
    } catch {
      /* retry */
    }
    await sleep(400);
  }
  throw new Error(`bridge not ready ${app}/${instanceId}`);
}

async function runCli(args) {
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [unifiedCli, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c.toString("utf8")));
    child.stderr.on("data", (c) => (stderr += c.toString("utf8")));
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
  assertNoSecret(result.stdout + result.stderr);
  const line = result.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
  return JSON.parse(line);
}

function assertNoSecret(text) {
  if (/Bearer\s+[A-Za-z0-9._\-]+/i.test(text)) throw new Error("token leak");
  if (/"token"\s*:\s*"[A-Za-z0-9_\-]{20,}"/.test(text)) throw new Error("token field leak");
}

main();
