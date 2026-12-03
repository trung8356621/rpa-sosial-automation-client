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
  expiresAt: number;
  stop: () => Promise<void>;
};

/** Shared discovery root for unified CLI (Creator and Client). */
export function qaBridgeDiscoveryDir() {
  return (
    process.env.RPA_EMBEDDED_BROWSER_MCP_DISCOVERY_DIR ||
    path.join(homedir(), "AppData", "Local", "RpaQaBrowserMcp", "bridges")
  );
}

export async function startClientEmbeddedBrowserMcp(options: {
  embedded: EmbeddedBrowser;
  instanceId: string;
  port: number;
  runtimeDir: string;
  runtimeOptIn?: boolean;
}): Promise<ClientQaBridgeHandle> {
  const port = options.port;
  const ttlMs = Number(process.env.RPA_EMBEDDED_BROWSER_MCP_TTL_MS || 30 * 60 * 1000);
  const token = (!options.runtimeOptIn && process.env.RPA_EMBEDDED_BROWSER_MCP_TOKEN) || newBridgeToken();
  const allowlist = String(
    process.env.RPA_EMBEDDED_BROWSER_MCP_ALLOWLIST || "http://127.0.0.1,http://localhost",
  )
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((entry) => !options.runtimeOptIn || /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/?$/i.test(entry));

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

  const host = new ClientEmbeddedBrowserMcpHost(
    options.embedded,
    security,
    options.instanceId,
    options.runtimeOptIn,
  );
  const listener = await listenClientQaBridge({ host, security, port });
  const discoveryDir = qaBridgeDiscoveryDir();
  const discoveryPath = path.join(discoveryDir, `client-${options.instanceId}-${process.pid}.json`);
  let stopping: Promise<void> | undefined;
  const stop = () => {
    security.revoke();
    return stopping ??= (async () => {
      await listener.close();
      await Promise.all([runtimePath, discoveryPath].map(async (file) => {
        try {
          await unlink(file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }));
      await security.audit("bridge.stop");
    })();
  };

  try {
    await security.audit("mcp.listen", { host: "127.0.0.1", port: listener.port, path: "/qa/call" });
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

    await mkdir(discoveryDir, { recursive: true });
    // Discovery file: no raw token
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

    await security.audit("bridge.start", {
      port: listener.port,
      runtimePath,
      discoveryPath,
    });

    return { host, listener, runtimePath, discoveryPath, expiresAt: security.expiresAt, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
