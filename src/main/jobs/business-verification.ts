import type { AuthScriptVariable } from "../auth/auth-script-types.js";

export type BusinessVerificationMode =
  | "wordpress_draft"
  | "status_execution"
  | "sandbox_post_presence"
  | "known_post_collection"
  | "unsupported_collection";

export type BusinessVerificationFailureCode =
  | "BUSINESS_VERIFICATION_UNSUPPORTED"
  | "BUSINESS_VERIFICATION_INVALID"
  | "BUSINESS_VERIFICATION_CONFLICT";

export type BusinessVerificationResolution =
  | {
      ok: true;
      mode: BusinessVerificationMode;
      source: "explicit" | "legacy_title" | "default_status" | "result_type_collection";
    }
  | {
      ok: false;
      code: BusinessVerificationFailureCode;
      reason: string;
    };

const WP_ALIASES = new Set(["wordpress_draft", "wp_draft"]);
const STATUS_ALIASES = new Set(["status_execution", "status", "none"]);
const SANDBOX_POST_ALIASES = new Set([
  "sandbox_post_presence",
  "sandbox_post",
  "qa_sandbox_post",
  "qa_sandbox_facebook_post",
]);

type VerifierFieldRead =
  | { kind: "absent" }
  | { kind: "invalid_type" }
  | { kind: "unsupported"; raw: string }
  | { kind: "ok"; canonical: "wordpress_draft" | "status_execution" | "sandbox_post_presence" };

function readVerifierField(manifest: Record<string, unknown>, key: string): VerifierFieldRead {
  // Presence-based: omitted key ≠ explicit null / empty.
  if (!Object.prototype.hasOwnProperty.call(manifest, key)) {
    return { kind: "absent" };
  }
  const raw = manifest[key];
  if (raw === null || raw === undefined) {
    return { kind: "invalid_type" };
  }
  if (typeof raw !== "string") {
    return { kind: "invalid_type" };
  }
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "") {
    // Key present with empty/whitespace string — not undeclared, not a supported verifier.
    return { kind: "unsupported", raw: "" };
  }
  if (WP_ALIASES.has(trimmed)) {
    return { kind: "ok", canonical: "wordpress_draft" };
  }
  if (STATUS_ALIASES.has(trimmed)) {
    return { kind: "ok", canonical: "status_execution" };
  }
  if (SANDBOX_POST_ALIASES.has(trimmed)) {
    return { kind: "ok", canonical: "sandbox_post_presence" };
  }
  return { kind: "unsupported", raw: trimmed };
}

/**
 * Resolve post-execution business verification from Script manifest contract.
 *
 * Distinctions (fail-closed):
 * - Verifier undeclared → legacy title heuristic or default status_execution (allowed).
 * - Verifier declared + supported → use explicit mode (aliases normalized).
 * - Verifier declared + unsupported / wrong type → reject (no status_execution fallback).
 * - Conflicting business_verification vs verification_mode → reject.
 * - Unknown result_type → reject.
 * - Only the explicitly versioned known-post collector is executable.
 */
export function resolveBusinessVerification(params: {
  variables: AuthScriptVariable[];
  manifest?: Record<string, unknown> | null;
}): BusinessVerificationResolution {
  const manifest = params.manifest && typeof params.manifest === "object" ? params.manifest : {};

  if (Object.prototype.hasOwnProperty.call(manifest, "result_type")) {
    const resultTypeRaw = manifest.result_type;
    if (
      resultTypeRaw !== null &&
      resultTypeRaw !== undefined &&
      typeof resultTypeRaw !== "string" &&
      typeof resultTypeRaw !== "number"
    ) {
      return {
        ok: false,
        code: "BUSINESS_VERIFICATION_INVALID",
        reason: "manifest.result_type must be a string (status | collection).",
      };
    }
  }

  const resultType = String(manifest.result_type ?? "status")
    .trim()
    .toLowerCase();

  if (resultType !== "" && resultType !== "status" && resultType !== "collection") {
    return {
      ok: false,
      code: "BUSINESS_VERIFICATION_INVALID",
      reason: `Unsupported result_type=${resultType}; expected status | collection.`,
    };
  }

  if (resultType === "collection") {
    if (manifest.collection_type === "known_post_v1") {
      const steps = manifest.steps;
      if (!Array.isArray(steps) || steps.length !== 0 ||
          Object.hasOwn(manifest, "business_verification") || Object.hasOwn(manifest, "verification_mode")) {
        return { ok: false, code: "BUSINESS_VERIFICATION_INVALID", reason: "Known-post collection requires an empty action list and no write verifier." };
      }
      return { ok: true, mode: "known_post_collection", source: "result_type_collection" };
    }
    return { ok: true, mode: "unsupported_collection", source: "result_type_collection" };
  }

  const primary = readVerifierField(manifest, "business_verification");
  const alias = readVerifierField(manifest, "verification_mode");

  if (primary.kind === "invalid_type" || alias.kind === "invalid_type") {
    return {
      ok: false,
      code: "BUSINESS_VERIFICATION_INVALID",
      reason: "Verifier metadata must be a string (business_verification / verification_mode).",
    };
  }

  if (primary.kind === "unsupported" || alias.kind === "unsupported") {
    const raw =
      (primary.kind === "unsupported" ? primary.raw : null) ??
      (alias.kind === "unsupported" ? alias.raw : "unknown");
    return {
      ok: false,
      code: "BUSINESS_VERIFICATION_INVALID",
      reason: `Unsupported verifier=${raw}; expected wordpress_draft | status_execution | sandbox_post_presence (aliases: wp_draft, status, none, sandbox_post, qa_sandbox_post).`,
    };
  }

  if (primary.kind === "ok" && alias.kind === "ok" && primary.canonical !== alias.canonical) {
    return {
      ok: false,
      code: "BUSINESS_VERIFICATION_CONFLICT",
      reason: `Conflicting verifier fields: business_verification=${primary.canonical} vs verification_mode=${alias.canonical}.`,
    };
  }

  if (primary.kind === "ok") {
    return { ok: true, mode: primary.canonical, source: "explicit" };
  }
  if (alias.kind === "ok") {
    return { ok: true, mode: alias.canonical, source: "explicit" };
  }

  // Undeclared verifier — legacy fallbacks still allowed.
  const wantsTitle = params.variables.some(
    (v) => (v.key || "").trim().toLowerCase() === "title"
  );
  if (wantsTitle) {
    return { ok: true, mode: "wordpress_draft", source: "legacy_title" };
  }

  return { ok: true, mode: "status_execution", source: "default_status" };
}

/**
 * Back-compat mode selector. Invalid/conflicting metadata returns a sentinel mode string
 * so callers that only inspect the mode can still detect fail-closed outcomes.
 */
export function resolveBusinessVerificationMode(params: {
  variables: AuthScriptVariable[];
  manifest?: Record<string, unknown> | null;
}): BusinessVerificationMode | "invalid_verifier_metadata" | "conflicting_verifier" {
  const resolved = resolveBusinessVerification(params);
  if (!resolved.ok) {
    return resolved.code === "BUSINESS_VERIFICATION_CONFLICT"
      ? "conflicting_verifier"
      : "invalid_verifier_metadata";
  }
  return resolved.mode;
}
