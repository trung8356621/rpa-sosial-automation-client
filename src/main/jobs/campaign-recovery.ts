import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import sharp from "sharp";
import type { ClientConnection } from "../connection/client-connection.js";
import type { VisualOrcExecutor } from "../orc/visual-executor.js";
import type { Rect } from "../orc/contracts.js";
import { matchTemplate } from "../orc/visual.js";
import type { CampaignJobClaim } from "./contracts.js";

const base = "/api/v1/social-automation/client";
type Frame = Awaited<ReturnType<VisualOrcExecutor["captureRecoveryFrame"]>>;
type Template = {
  id: number;
  visual_template_id: string;
  modal_roi: Rect;
  target_roi: Rect;
  match_threshold: number;
  enabled: boolean;
};
type Pin = {
  release_id: number;
  package_key: string;
  version: string;
  content_digest: string;
  execution_digest: string;
  manifest?: unknown;
};
type Tag = {
  id: number;
  error_tag_id: string;
  platform: string;
  site_scope: string | null;
  enabled: boolean;
  executable: boolean;
  max_attempts_per_step: number;
  handler_release_id: number;
  handler: Pin;
  templates: Template[];
};

function cropRect(roi: Rect, frame: { width: number; height: number }): Rect {
  if (!roi || ![roi.x, roi.y, roi.width, roi.height].every(Number.isFinite) ||
      roi.x < 0 || roi.y < 0 || roi.width <= 0 || roi.height <= 0 ||
      roi.x + roi.width > 1.00001 || roi.y + roi.height > 1.00001) throw new Error("Invalid Recovery ROI");
  const x = Math.round(roi.x * frame.width);
  const y = Math.round(roi.y * frame.height);
  return {
    x, y,
    width: Math.min(frame.width, Math.round((roi.x + roi.width) * frame.width)) - x,
    height: Math.min(frame.height, Math.round((roi.y + roi.height) * frame.height)) - y,
  };
}

function crop(bytes: Buffer, rect: Rect) {
  return sharp(bytes).extract({ left: rect.x, top: rect.y, width: rect.width, height: rect.height }).png().toBuffer();
}

function normalized(rect: Rect, frame: Frame): Rect {
  return { x: rect.x / frame.width, y: rect.y / frame.height, width: rect.width / frame.width, height: rect.height / frame.height };
}

function inScope(tag: Tag, frame: Frame, siteKey: string, siteUrl: string) {
  const url = new URL(frame.url);
  const host = url.hostname;
  return url.origin === new URL(siteUrl).origin &&
    (tag.platform === siteKey || host === tag.platform || host.endsWith("." + tag.platform) ||
      host.split(".").slice(0, -1).includes(tag.platform)) &&
    (!tag.site_scope || host === tag.site_scope.toLowerCase());
}

export function isDismissModalRelease(raw: unknown, pin: Pin): boolean {
  if (!raw || typeof raw !== "object") return false;
  const release = raw as Pin & { status?: string; manifest?: { runtime_contract?: string; steps?: unknown[]; assets?: unknown[]; variables?: unknown[] } };
  const manifest = release.manifest;
  const step = manifest?.steps?.[0] as { action?: unknown; targetSource?: unknown; target?: unknown } | undefined;
  return Number.isSafeInteger(pin.release_id) && pin.release_id > 0 &&
    release.status === "published" && release.release_id === pin.release_id && release.package_key === pin.package_key && release.version === pin.version &&
    [pin.content_digest, pin.execution_digest].every((digest) => /^[a-f0-9]{64}$/i.test(digest)) &&
    release.content_digest === pin.content_digest && release.execution_digest === pin.execution_digest && isDeepStrictEqual(manifest, pin.manifest) &&
    manifest?.runtime_contract === "recovery_handler_v1" && manifest.steps?.length === 1 &&
    step?.action === "CLICK_TARGET" && step.targetSource === "recovery_runtime" && step.target === "click_coordinates" &&
    (!manifest.assets || manifest.assets.length === 0) && (!manifest.variables || manifest.variables.length === 0);
}

export class CampaignRecovery {
  constructor(private readonly connection: Pick<ClientConnection, "getConnectionToken" | "requestWithAuth">) {}

  async recover(params: {
    claim: CampaignJobClaim;
    stepId: string;
    orc: VisualOrcExecutor;
    signal: AbortSignal;
    deadline: number;
    siteUrl: string;
    checkLease: () => Promise<boolean>;
    settleAfterClick?: () => Promise<unknown>;
  }): Promise<"verified" | "unresolved" | "unresolved_after_handler"> {
    const { claim, stepId, orc, signal, deadline, siteUrl, checkLease } = params;
    const connectionToken = this.connection.getConnectionToken();
    if (!connectionToken) return "unresolved";
    const valid = () => !signal.aborted && Date.now() < deadline && Date.now() < Date.parse(claim.lease_expires_at)
      && this.connection.getConnectionToken() === connectionToken;
    if (!valid()) return "unresolved";
    const request = (route: string, body?: Record<string, unknown>) => {
      if (!valid()) throw new Error("Recovery lease or deadline expired");
      const budget = Math.min(deadline, Date.parse(claim.lease_expires_at)) - Date.now();
      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.min(budget, 15_000)))]);
      return this.connection.requestWithAuth(base + route, body ? "POST" : "GET", body, undefined, requestSignal);
    };

    let dispatched = false;
    try {
      const registry = await request("/recovery-registry");
      if (registry.ok !== true || registry.schema_version !== 1 || !Array.isArray(registry.error_tags)) return "unresolved";
      const initial = await orc.captureRecoveryFrame();
      const tags = (registry.error_tags as Tag[]).filter((tag) => tag.enabled === true && tag.executable === true &&
        tag.max_attempts_per_step >= 1 && tag.handler_release_id === tag.handler?.release_id &&
        inScope(tag, initial, claim.site_key ?? "", siteUrl));

      const candidates = [];
      for (const tag of tags) {
        for (const template of tag.templates) {
          if (template.enabled !== true || !template.target_roi || !(template.match_threshold >= 0.5 && template.match_threshold <= 1)) continue;
          const response = await request("/recovery/templates/image", {
            connection_token: connectionToken, visual_template_id: template.visual_template_id, format: "json",
          });
          if (response.ok !== true || response.visual_template_id !== template.visual_template_id ||
              typeof response.asset_base64 !== "string" || typeof response.sha256 !== "string") return "unresolved";
          const bytes = Buffer.from(response.asset_base64, "base64");
          if (createHash("sha256").update(bytes).digest("hex") !== response.sha256.toLowerCase()) return "unresolved";
          const dimensions = await sharp(bytes).metadata();
          if (dimensions.width !== initial.width || dimensions.height !== initial.height) return "unresolved";
          const roi = cropRect(template.modal_roi, initial);
          const target = cropRect(template.target_roi, initial);
          if (target.x < roi.x || target.y < roi.y ||
              target.x + target.width > roi.x + roi.width || target.y + target.height > roi.y + roi.height) return "unresolved";
          const [modalImage, targetImage] = await Promise.all([crop(bytes, roi), crop(bytes, target)]);
          const threshold = Math.max(0.96, template.match_threshold);
          const match = await matchTemplate(initial.bytes, modalImage, roi, { expand: true, threshold });
          if (match.ambiguous) return "unresolved";
          if (match.score >= threshold) candidates.push({ tag, template, roi, target, modalImage, targetImage, threshold });
          if (candidates.length > 1) return "unresolved";
        }
      }
      const candidate = candidates[0];
      if (!candidate) return "unresolved";
      const { tag, template, roi, target, modalImage, targetImage, threshold } = candidate;
      const pulled = await request("/recovery/handlers/pull", {
        connection_token: connectionToken, error_tag_id: tag.error_tag_id, release_id: tag.handler_release_id,
      });
      if (pulled.ok !== true || !isDismissModalRelease(pulled.release, tag.handler) || !await checkLease() || !valid()) return "unresolved";
      const frame = await orc.captureRecoveryFrame();
      const sameViewport = (next: Frame) => next.width === initial.width && next.height === initial.height &&
        next.url === initial.url && next.zoom === initial.zoom;
      if (!sameViewport(frame)) return "unresolved";
      const modal = await matchTemplate(frame.bytes, modalImage, roi, { expand: true, threshold });
      if (modal.ambiguous || modal.score < threshold) return "unresolved";
      const modalBox = { ...roi, x: modal.x - roi.width / 2, y: modal.y - roi.height / 2 };
      const targetBox = { ...target, x: modalBox.x + target.x - roi.x, y: modalBox.y + target.y - roi.y };
      const selected = await matchTemplate(frame.bytes, targetImage, targetBox, { threshold });
      if (selected.ambiguous || selected.score < threshold ||
          Math.abs(selected.x - (targetBox.x + targetBox.width / 2)) > 1 ||
          Math.abs(selected.y - (targetBox.y + targetBox.height / 2)) > 1 || !valid()) return "unresolved";
      const click = { x: Math.floor(selected.x), y: Math.floor(selected.y) };
      const viewport = { width: frame.width, height: frame.height };
      let verified = false;
      dispatched = true;
      try {
        const result = await orc.executeVisualStep({
          payload: { action: "CLICK_TARGET", targetSource: "recovery_runtime" },
          template: Buffer.alloc(0),
          recoveryTarget: { ...click, ...viewport, url: frame.url, zoom: frame.zoom, frameBytes: frame.bytes, canDispatch: valid },
          signal,
        });
        if (result.kind === "ok" && valid()) {
          await params.settleAfterClick?.();
          const after = await orc.captureRecoveryFrame();
          if (sameViewport(after)) {
            const remaining = await matchTemplate(after.bytes, modalImage, roi, { expand: true, threshold });
            verified = !remaining.ambiguous && remaining.score < 0.94;
          }
        }
      } catch {
        // A dispatch or verification error preserves the original step failure.
      }
      const report = await request("/recovery-results", {
        attempt_uuid: claim.attempt_id,
        lease_token: claim.lease_token,
        error_tag_id: tag.id,
        visual_template_id: template.id,
        handler_release_id: tag.handler_release_id,
        failed_step_id: stepId,
        recovery_attempt_no: 1,
        match_confidence: Math.min(modal.score, selected.score),
        verification_outcome: verified ? "passed" : "failed",
        idempotency_key: "recovery:" + claim.attempt_id + ":" + stepId + ":1",
        runtime_input: {
          matched_error_tag_id: tag.id,
          matched_visual_template_id: template.id,
          modal_bounding_box: normalized(modalBox, frame),
          selected_target_bounding_box: normalized(targetBox, frame),
          click_coordinates: click,
          viewport,
        },
      });
      return verified && report.ok === true && report.attempt_uuid === claim.attempt_id && valid()
        ? "verified" : "unresolved_after_handler";
    } catch {
      return dispatched ? "unresolved_after_handler" : "unresolved";
    }
  }
}
