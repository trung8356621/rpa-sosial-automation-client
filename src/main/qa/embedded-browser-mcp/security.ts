import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";

const DEFAULT_TTL_MS = 30 * 60 * 1000;

export type QaBridgeSecurity = ReturnType<typeof createQaBridgeSecurity>;

export function createQaBridgeSecurity(options: {
  enabled: boolean;
  token: string;
  allowlist: string[];
  auditPath: string;
  ttlMs?: number;
}) {
  let enabled = options.enabled === true;
  const token = String(options.token || "");
  const allowlist = (options.allowlist || []).map(normalizeOrigin);
  const auditPath = options.auditPath;
  const ttlMs = Number.isFinite(options.ttlMs) ? Number(options.ttlMs) : DEFAULT_TTL_MS;
  const startedAt = Date.now();
  const sessionId = randomBytes(8).toString("hex");

  function assertEnabled() {
    if (!enabled) {
      throw Object.assign(new Error("Embedded Browser MCP bridge is OFF."), { code: "BRIDGE_OFF" });
    }
  }

  function assertFreshSession() {
    assertEnabled();
    if (Date.now() - startedAt > ttlMs) {
      throw Object.assign(new Error("Bridge session expired."), { code: "SESSION_EXPIRED" });
    }
  }

  function assertAuth(headerValue: string | string[] | undefined) {
    assertEnabled();
    assertFreshSession();
    if (!token || token.length < 32) {
      throw Object.assign(new Error("Bridge token missing or too short."), {
        code: "AUTH_MISCONFIGURED",
      });
    }
    const expected = `Bearer ${token}`;
    const provided = String(Array.isArray(headerValue) ? headerValue[0] : headerValue || "");
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw Object.assign(new Error("Unauthorized."), { code: "UNAUTHORIZED" });
    }
  }

  function assertUrlAllowed(url: string) {
    if (!url || url === "about:blank") return;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw Object.assign(new Error("URL is not allowlisted."), { code: "URL_DENIED" });
    }
    if (parsed.protocol === "about:") return;
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw Object.assign(new Error(`Protocol not allowlisted: ${parsed.protocol}`), {
        code: "URL_DENIED",
      });
    }
    const host = parsed.hostname.toLowerCase();
    const loopback = host === "127.0.0.1" || host === "localhost";
    const origin = normalizeOrigin(parsed.origin);
    const originHostOnly = normalizeOrigin(`${parsed.protocol}//${parsed.hostname}`);
    const allowed =
      allowlist.includes(origin) ||
      allowlist.includes(originHostOnly) ||
      (loopback &&
        allowlist.some((entry) => entry.includes("127.0.0.1") || entry.includes("localhost")));
    if (!allowed) {
      throw Object.assign(new Error(`Origin not allowlisted: ${origin}`), { code: "URL_DENIED" });
    }
  }

  async function audit(event: string, detail: Record<string, unknown> = {}) {
    await mkdir(path.dirname(auditPath), { recursive: true });
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      sessionId,
      event,
      detail: redact(detail),
    });
    await appendFile(auditPath, line + "\n", "utf8");
  }

  return {
    get enabled() { return enabled; },
    revoke: () => { enabled = false; },
    sessionId,
    expiresAt: startedAt + ttlMs,
    token,
    tokenFingerprint: token ? sha12(token) : null,
    assertEnabled,
    assertFreshSession,
    assertAuth,
    assertUrlAllowed,
    audit,
  };
}

function normalizeOrigin(value: string) {
  return String(value || "").replace(/\/$/, "").toLowerCase();
}

function sha12(value: string) {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

function redact(detail: Record<string, unknown>) {
  const clone: Record<string, unknown> = { ...detail };
  for (const key of Object.keys(clone)) {
    if (/token|cookie|password|secret|authorization|pngBase64/i.test(key)) {
      clone[key] = "[redacted]";
    }
  }
  return clone;
}

export function newBridgeToken() {
  return randomBytes(32).toString("base64url");
}
