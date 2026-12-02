import type { AuthScriptVariable } from "../auth/auth-script-types.js";

export type BusinessVerificationMode =
  | "wordpress_draft"
  | "status_execution"
  | "unsupported_collection";

/**
 * Select post-execution business verification from Script manifest contract.
 *
 * - WordPress create_post style: declared `title` variable → draft DOM proof required.
 * - Generic status scripts: ORC/DOM execution success is the completion contract
 *   (result_type status / default). Does not invent draft success.
 * - collection: Campaign executor has no collector verifier → fail closed.
 */
export function resolveBusinessVerificationMode(params: {
  variables: AuthScriptVariable[];
  manifest?: Record<string, unknown> | null;
}): BusinessVerificationMode {
  const manifest = params.manifest && typeof params.manifest === "object" ? params.manifest : {};
  const resultType = String(manifest.result_type ?? "status")
    .trim()
    .toLowerCase();

  if (resultType === "collection") {
    return "unsupported_collection";
  }

  const explicit = String(
    manifest.business_verification ?? manifest.verification_mode ?? ""
  )
    .trim()
    .toLowerCase();
  if (explicit === "wordpress_draft" || explicit === "wp_draft") {
    return "wordpress_draft";
  }
  if (explicit === "status" || explicit === "status_execution" || explicit === "none") {
    return "status_execution";
  }

  const wantsTitle = params.variables.some(
    (v) => (v.key || "").trim().toLowerCase() === "title"
  );
  if (wantsTitle) {
    return "wordpress_draft";
  }

  return "status_execution";
}
