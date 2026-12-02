import { mkdir, writeFile, unlink } from "node:fs/promises";
import path from "node:path";
import { homedir } from "node:os";
import type { EmbeddedBrowser } from "../../browser/embedded-browser.js";
import { createQaBridgeSecurity, newBridgeToken } from "./security.js";
import { ClientEmbeddedBrowserMcpHost } from "./host.js";
import { listenClientQaBridge, type QaBridgeListener } from "./server.js";

export type ClientQaBridgeHandle = {
  host: ClientEmbeddedBrowserMcpHost;
  listener: QaBridgeListener;
  runtimePath: string;
  discoveryPath: string;
  stop: () => Promise<void>;
};

export function qaBridgeDiscoveryDir() {
  return (
    process.env.RPA_EMBEDDED_BROWSER_MCP_DISCOVERY_DIR ||
    path.join(homedir(), "AppData", "Local", "RpaQaBrowserMcp", "bridges")
  );
}

export async function startClientEmbeddedBrowserMcp(options: {
  embedded: EmbeddedBrowser;
  instanceId: string;
  runtimeDir: string;
  port?: number;
}): Promise<ClientQaBridgeHandle | null> {
  if (process.env.RPA_EMBEDDED_BROWSER_MCP !== "1") {
    return null;
  }

  const port =
    options.port ??
    Number(process.env.RPA_EMBEDDED_BROWSER_MCP_PORT || 18181);
  const ttlMs = Number(process.env.RPA_EMBEDDED_BROWSER_MCP_TTL_MS || 30 * 60 * 1000);
  const token = process.env.RPA_EMBEDDED_BROWSER_MCP_TOKEN || newBridgeToken();
  const allowlist = String(
    process.env.RPA_EMBEDDED_BROWSER_MCP_ALLOWLIST || "http://127.0.0.1,http://localhost",
  )
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  await mkdir(options.runtimeDir, { recursive: true });
  const auditPath = path.join(options.runtimeDir, "audit.ndjson");
  const runtimePath = path.join(options.runtimeDir, "runtime.json");
  const security = createQaBridgeSecurity({
    enabled: true,
    token,
    allowlist,
    auditPath,
    ttlMs,
  });

  const host = new ClientEmbeddedBrowserMcpHost(options.embedded, security, options.instanceId);
  const listener = await listenClientQaBridge({ host, security, port });

  const runtime = {
    ok: true,
    bridge: "client-embedded-browser-mcp",
    app: "client",
    instanceId: options.instanceId,
    pid: process.pid,
    mcpUrl: listener.url,
    healthUrl: listener.healthUrl,
    qaCallUrl: listener.qaCallUrl,
    port: listener.port,
    sessionId: security.sessionId,
    expiresAt: new Date(security.expiresAt).toISOString(),
    tokenFingerprint: security.tokenFingerprint,
    token,
    allowlist,
    note: "QA-only Client bridge. Loopback. Default OFF.",
  };
  await writeFile(runtimePath, JSON.stringify(runtime, null, 2), "utf8");

  const discoveryDir = qaBridgeDiscoveryDir();
  await mkdir(discoveryDir, { recursive: true });
  const discoveryPath = path.join(
    discoveryDir,
    `client-${options.instanceId}-${process.pid}.json`,
  );
  await writeFile(
    discoveryPath,
    JSON.stringify(
      {
        ok: true,
        app: "client",
        instanceId: options.instanceId,
        pid: process.pid,
        port: listener.port,
        healthUrl: listener.healthUrl,
        qaCallUrl: listener.qaCallUrl,
        runtimePath,
        sessionId: security.sessionId,
        expiresAt: runtime.expiresAt,
        tokenFingerprint: security.tokenFingerprint,
        updatedAt: new Date().toISOString(),
      },
      null,
      2,
    ),
    "utf8",
  );

  await security.audit("bridge.start", { port: listener.port, instanceId: options.instanceId });

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    try {
      await listener.close();
    } catch {
      /* ignore */
    }
    try {
      await unlink(runtimePath);
    } catch {
      /* ignore */
    }
    try {
      await unlink(discoveryPath);
    } catch {
      /* ignore */
    }
    await security.audit("bridge.stop", {});
  };

  return { host, listener, runtimePath, discoveryPath, stop };
}
