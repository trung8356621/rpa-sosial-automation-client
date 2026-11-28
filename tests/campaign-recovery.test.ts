import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import sharp from "sharp";
import { CampaignRecovery } from "../src/main/jobs/campaign-recovery.js";
import type { CampaignJobClaim } from "../src/main/jobs/contracts.js";
import { VisualOrcExecutor } from "../src/main/orc/visual-executor.js";

const width = 64, height = 48;
const url = "https://sandbox.example/modal";
const screenshot = async () => {
  const bytes = Buffer.alloc(width * height * 3);
  for (let y = 9; y < 35; y++) {
    for (let x = 8; x < 55; x++) {
      const i = (y * width + x) * 3;
      bytes[i] = (x * 73 + y * 41) % 256;
      bytes[i + 1] = (x * 29 + y * 71) % 256;
      bytes[i + 2] = (x * 53 + y * 11) % 256;
    }
  }
  return sharp(bytes, { raw: { width, height, channels: 3 } }).png().toBuffer();
};
const roi = (x: number, y: number, w: number, h: number) =>
  ({ x: x / width, y: y / height, width: w / width, height: h / height });

for (const [name, target, outcome] of [
  ["X-close", roi(47, 10, 7, 7), "verified"],
  ["operator-selected confirmation", roi(27, 24, 12, 8), "verified"],
  ["unknown modal", roi(47, 10, 7, 7), "unresolved"],
  ["template mismatch", roi(47, 10, 7, 7), "unresolved"],
  ["unavailable Handler", roi(47, 10, 7, 7), "unresolved"],
  ["failed Handler", roi(47, 10, 7, 7), "unresolved_after_handler"],
  ["failed verification", roi(47, 10, 7, 7), "unresolved_after_handler"],
  ["stale lease before click", roi(47, 10, 7, 7), "unresolved"],
  ["stale lease when reporting", roi(47, 10, 7, 7), "unresolved_after_handler"],
  ["recovery limit", roi(47, 10, 7, 7), "unresolved"],
] as const) {
  test(name, async () => {
    const reference = await screenshot();
    const empty = await sharp({ create: { width, height, channels: 3, background: "#000" } }).png().toBuffer();
    const clicks: number[][] = [];
    const execution = new VisualOrcExecutor({
      capture: async () => ({ width, height, url, zoom: 1, id: "capture" }),
      captureBuffer: () => (clicks.length && name !== "failed verification" || name === "template mismatch") ? empty : reference,
      click: (x: number, y: number) => {
        if (name === "failed Handler") throw new Error("click failed");
        clicks.push([x, y]);
      },
    } as never);
    const manifest = {
      runtime_contract: "recovery_handler_v1",
      steps: [{ action: "CLICK_TARGET", targetSource: "recovery_runtime", target: "click_coordinates" }],
    };
    const pin = {
      release_id: 12, package_key: "dismiss-modal", version: "1", content_digest: "a".repeat(64),
      execution_digest: "b".repeat(64), manifest,
    };
    const requests: string[] = [];
    const reports: Record<string, unknown>[] = [];
    const recovery = new CampaignRecovery({
      getConnectionToken: () => "connection",
      requestWithAuth: async (path, _method, body) => {
        requests.push(path);
        if (path.endsWith("/recovery-registry")) {
          return { ok: true, schema_version: 1, error_tags: name === "unknown modal" ? [] : [{
            enabled: true, executable: true, id: 8, error_tag_id: "tag", platform: "sandbox", site_scope: "sandbox.example",
            max_attempts_per_step: name === "recovery limit" ? 0 : 1, handler: pin, handler_release_id: 12,
            templates: [{ id: 3, visual_template_id: "tpl", enabled: true, modal_roi: roi(8, 9, 47, 26), target_roi: target, match_threshold: 0.96 }],
          }] };
        }
        if (path.endsWith("/templates/image")) return {
          ok: true, visual_template_id: "tpl", asset_base64: reference.toString("base64"),
          sha256: createHash("sha256").update(reference).digest("hex"),
        };
        if (path.endsWith("/handlers/pull")) return name === "unavailable Handler" ? { ok: false } : {
          ok: true, release: { ...pin, status: "published" },
        };
        assert.ok(path.endsWith("/recovery-results"));
        reports.push(body!);
        if (name === "stale lease when reporting") throw new Error("stale_attempt_or_lease");
        return { ok: true, attempt_uuid: "attempt" };
      },
    });
    const claim = {
      attempt_id: "attempt", job_id: "job", lease_token: "job-lease",
      lease_expires_at: new Date(Date.now() + 30_000).toISOString(), site_key: "sandbox",
    } as CampaignJobClaim;
    assert.equal(await recovery.recover({
      claim, orc: execution, stepId: "verify", siteUrl: url,
      deadline: Date.now() + 30_000, signal: new AbortController().signal,
      checkLease: async () => name !== "stale lease before click",
    }), outcome);
    if (outcome === "unresolved") {
      assert.equal(clicks.length, 0);
      assert.equal(reports.length, 0);
    } else {
      if (name !== "failed Handler") assert.deepEqual(clicks, [[
        Math.floor((target.x + target.width / 2) * width), Math.floor((target.y + target.height / 2) * height),
      ]]);
      assert.equal(reports.length, 1);
      assert.equal(reports[0].attempt_uuid, claim.attempt_id);
      assert.equal(reports[0].lease_token, claim.lease_token);
      assert.equal(reports[0].recovery_attempt_no, 1);
      assert.equal(reports[0].verification_outcome, name === "failed verification" || name === "failed Handler" ? "failed" : "passed");
    }
    assert.ok(requests.every((path) => !path.includes("/jobs")));
  });
}

test("dynamic click refuses out-of-range coordinates, stale viewport and missing trusted input", async () => {
  const exec = new VisualOrcExecutor({
    capture: async () => ({ width, height, url, zoom: 1 }),
    click: () => assert.fail("Unexpected click"),
  } as never);
  const payload = { action: "CLICK_TARGET", targetSource: "recovery_runtime" } as const;
  const point = { x: 6, y: 8, width, height, url, zoom: 1, canDispatch: () => true };
  for (const recoveryTarget of [undefined, { ...point, x: width }, { ...point, width: width + 1 }, { ...point, canDispatch: () => false }]) {
    assert.equal((await exec.executeVisualStep({ payload, template: Buffer.alloc(0), recoveryTarget })).kind, "error");
  }
});
