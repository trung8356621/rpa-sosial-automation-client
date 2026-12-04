import test from "node:test";
import assert from "node:assert/strict";
import { authStepToVisualPayload } from "../src/main/orc/step-to-payload.js";
import { effectiveMatchTo } from "../src/main/orc/match-to.js";
import { OrcAssetStore } from "../src/main/orc/asset-store.js";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

test("scoped write requires a complete, bound identity and keeps legacy writes unchanged", () => {
  const step = {
    action: "CLICK_AND_TYPE_SCOPED",
    target: { asset: "editor.png", roi: { x: 1, y: 2, width: 20, height: 10 } },
    writeIdentity: { version: 1, permalink: { variable: "permalink" }, postId: "p1", parentId: null },
  };
  assert.deepEqual(authStepToVisualPayload(step, { permalink: "http://127.0.0.1:18844/posts/p1" })?.writeIdentity,
    { version: 1, permalink: "http://127.0.0.1:18844/posts/p1", postId: "p1", parentId: null });
  assert.throws(() => authStepToVisualPayload(step), /WRITE_IDENTITY_UNVERIFIED/);
  assert.throws(() => authStepToVisualPayload({ ...step, writeIdentity: null }), /WRITE_IDENTITY_UNVERIFIED/);
  assert.throws(() => authStepToVisualPayload({ ...step, action: "CLICK_AND_TYPE" }), /WRITE_IDENTITY_UNVERIFIED/);
  assert.equal(authStepToVisualPayload({ action: "CLICK_TARGET", target: step.target })?.writeIdentity, undefined);
});

test("authStepToVisualPayload preserves Creator CLICK_TARGET schema", () => {
  const p = authStepToVisualPayload({
    id: "step-click",
    action: "CLICK_TARGET",
    method: "auto",
    threshold: 0.96,
    target: {
      asset: "ee23380e-02b5-4c60-abfb-dd8b3ce16756.png",
      roi: { x: 166, y: 313, width: 684, height: 131 },
      matchTo: "top",
      environment: { width: 1024, height: 560, zoom: 1 },
      ocr: {
        confirmed: true,
        language: "vie+eng",
        kind: "line",
        text: "[redacted]",
        confidence: 88,
        bbox: { x: 16, y: 13, width: 168, height: 41 },
      },
    },
  });
  assert.ok(p);
  assert.equal(p!.action, "CLICK_TARGET");
  assert.equal(p!.target?.asset, "ee23380e-02b5-4c60-abfb-dd8b3ce16756.png");
  assert.equal(p!.target?.matchTo, "top");
  assert.equal(p!.target?.ocr?.confirmed, true);
  assert.equal(effectiveMatchTo(p!), "top");
});

test("E20 Registry image-only CLICK_TARGET maps to visual payload without CSS", () => {
  const p = authStepToVisualPayload({
    id: "7a08d148-94b3-4104-9ead-6c71288ded9e",
    version: 1,
    name: "E20 position click",
    action: "CLICK_TARGET",
    method: "image",
    threshold: 0.9,
    timeoutMs: 8000,
    target: {
      asset: "81dc0cc0-978b-4619-ad55-48a7df1b2b7a.png",
      roi: { x: 0, y: 0, width: 220, height: 72 },
      environment: { width: 1024, height: 560, zoom: 1 },
      matchTo: "none",
    },
  });
  assert.ok(p);
  assert.equal(p!.action, "CLICK_TARGET");
  assert.equal(p!.method, "image");
  assert.equal(p!.target?.asset, "81dc0cc0-978b-4619-ad55-48a7df1b2b7a.png");
  assert.equal(p!.target?.roi?.width, 220);
  assert.equal(p!.target?.matchTo, "none");
  assert.equal(p!.target?.ocr, undefined);
});

test("Bare CLICK_TARGET without target does not invent visual payload asset", () => {
  const p = authStepToVisualPayload({
    id: "7a08d148-94b3-4104-9ead-6c71288ded9e",
    action: "CLICK_TARGET",
    name: "E20 position click",
  });
  assert.ok(p);
  assert.equal(p!.action, "CLICK_TARGET");
  assert.equal(p!.target, undefined);
});

test("Creator SCROLL maps deltaY without inventing a visual asset", () => {
  const p = authStepToVisualPayload({
    id: "3d6dddb3-e010-4c5b-93b5-bf8f9f6f7ec5",
    name: "Reveal publish actions",
    action: "SCROLL",
    deltaY: 420,
    version: 1,
    timeoutMs: 5000,
  });
  assert.ok(p);
  assert.equal(p!.action, "SCROLL");
  assert.equal(p!.deltaY, 420);
  assert.equal(p!.target, undefined);
});

test("Creator SLEEP maps sleepMs without inventing a visual asset", () => {
  const p = authStepToVisualPayload({
    id: "settle-media",
    name: "Settle media previews",
    action: "SLEEP",
    sleepMs: 2500,
    version: 1,
    timeoutMs: 5000,
  });
  assert.ok(p);
  assert.equal(p!.action, "SLEEP");
  assert.equal(p!.sleepMs, 2500);
  assert.equal(p!.target, undefined);
});

test("OrcAssetStore caches verified bytes and rejects sha mismatch", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "orc-assets-"));
  try {
    const store = new OrcAssetStore(dir);
    const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    const sha = createHash("sha256").update(bytes).digest("hex");
    const loaded = await store.ensureAssets({
      accountId: "a",
      packageKey: "pkg",
      version: "1",
      releaseId: 1,
      assets: [{ path: "roi.png", sha256: sha, kind: "roi" }],
      download: async () => ({
        status: 200,
        body: { asset_base64: bytes.toString("base64"), sha256: sha },
      }),
    });
    assert.equal(loaded.ok, true);
    if (loaded.ok) {
      assert.ok(loaded.byPath.get("roi.png")?.equals(bytes));
    }
    const bad = await store.ensureAssets({
      accountId: "a",
      packageKey: "pkg",
      version: "1",
      releaseId: 1,
      assets: [{ path: "other.png", sha256: "ab".repeat(32), kind: "roi" }],
      download: async () => ({
        status: 200,
        body: { asset_base64: bytes.toString("base64") },
      }),
    });
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.equal(bad.code, "ASSET_INTEGRITY_FAILED");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
