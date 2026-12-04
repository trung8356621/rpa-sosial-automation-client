import test from "node:test";
import assert from "node:assert/strict";
import {
  resolveBusinessVerification,
  resolveBusinessVerificationMode,
} from "../src/main/jobs/business-verification.js";

test("title variable selects wordpress_draft verification", () => {
  assert.equal(
    resolveBusinessVerificationMode({
      variables: [{ id: "1", key: "title", type: "text" }],
      manifest: { result_type: "status" },
    }),
    "wordpress_draft"
  );
});

test("status script without title uses status_execution (not WP draft)", () => {
  assert.equal(
    resolveBusinessVerificationMode({
      variables: [{ id: "1", key: "note", type: "text" }],
      manifest: { result_type: "status", script_id: "any" },
    }),
    "status_execution"
  );
});

test("collection result_type is unsupported in Campaign executor", () => {
  assert.equal(
    resolveBusinessVerificationMode({
      variables: [],
      manifest: { result_type: "collection", collection_type: "feed_items" },
    }),
    "unsupported_collection"
  );
});

test("known-post collection enables only a pinned read-only package", () => {
  const manifest = { result_type: "collection", collection_type: "known_post_v1", steps: [] };
  assert.equal(resolveBusinessVerificationMode({ variables: [], manifest }), "known_post_collection");
  assert.equal(resolveBusinessVerification({
    variables: [], manifest: { ...manifest, steps: [{ action: "CLICK_TARGET" }] },
  }).ok, false);
  assert.equal(resolveBusinessVerification({
    variables: [], manifest: { ...manifest, business_verification: "wordpress_draft" },
  }).ok, false);
});

test("explicit business_verification overrides variable heuristic", () => {
  assert.equal(
    resolveBusinessVerificationMode({
      variables: [{ id: "1", key: "title", type: "text" }],
      manifest: { business_verification: "status_execution" },
    }),
    "status_execution"
  );
  assert.equal(
    resolveBusinessVerificationMode({
      variables: [],
      manifest: { business_verification: "wordpress_draft" },
    }),
    "wordpress_draft"
  );
});

test("legacy aliases normalize to canonical modes", () => {
  assert.equal(
    resolveBusinessVerificationMode({
      variables: [],
      manifest: { verification_mode: "wp_draft" },
    }),
    "wordpress_draft"
  );
  assert.equal(
    resolveBusinessVerificationMode({
      variables: [{ id: "1", key: "title", type: "text" }],
      manifest: { business_verification: "none" },
    }),
    "status_execution"
  );
});

test("undeclared optional metadata keeps default status fallback", () => {
  const resolved = resolveBusinessVerification({ variables: [], manifest: {} });
  assert.equal(resolved.ok, true);
  if (resolved.ok) {
    assert.equal(resolved.mode, "status_execution");
    assert.equal(resolved.source, "default_status");
  }
});

test("explicit null verifier is invalid (not undeclared)", () => {
  const primary = resolveBusinessVerification({
    variables: [],
    manifest: { business_verification: null },
  });
  assert.equal(primary.ok, false);
  if (!primary.ok) assert.equal(primary.code, "BUSINESS_VERIFICATION_INVALID");

  const alias = resolveBusinessVerification({
    variables: [],
    manifest: { verification_mode: null },
  });
  assert.equal(alias.ok, false);
  if (!alias.ok) assert.equal(alias.code, "BUSINESS_VERIFICATION_INVALID");
});

test("empty string verifier is invalid (key present)", () => {
  const resolved = resolveBusinessVerification({
    variables: [],
    manifest: { business_verification: "" },
  });
  assert.equal(resolved.ok, false);
  if (!resolved.ok) assert.equal(resolved.code, "BUSINESS_VERIFICATION_INVALID");
});

test("number boolean array object verifiers are invalid types", () => {
  for (const value of [1, true, false, ["status_execution"], { mode: "status_execution" }]) {
    const resolved = resolveBusinessVerification({
      variables: [],
      manifest: { business_verification: value },
    });
    assert.equal(resolved.ok, false, String(value));
    if (!resolved.ok) assert.equal(resolved.code, "BUSINESS_VERIFICATION_INVALID");
  }
});

test("unknown explicit verifier fails closed (no status fallback)", () => {
  const resolved = resolveBusinessVerification({
    variables: [],
    manifest: { result_type: "status", business_verification: "unrecognized_verifier" },
  });
  assert.equal(resolved.ok, false);
  if (!resolved.ok) {
    assert.equal(resolved.code, "BUSINESS_VERIFICATION_INVALID");
  }
  assert.equal(
    resolveBusinessVerificationMode({
      variables: [],
      manifest: { business_verification: "unrecognized_verifier" },
    }),
    "invalid_verifier_metadata"
  );
});

test("conflicting verifier aliases fail closed", () => {
  const resolved = resolveBusinessVerification({
    variables: [{ id: "1", key: "title", type: "text" }],
    manifest: {
      result_type: "status",
      business_verification: "status_execution",
      verification_mode: "wordpress_draft",
    },
  });
  assert.equal(resolved.ok, false);
  if (!resolved.ok) {
    assert.equal(resolved.code, "BUSINESS_VERIFICATION_CONFLICT");
  }
});

test("agreeing aliases are accepted", () => {
  assert.equal(
    resolveBusinessVerificationMode({
      variables: [],
      manifest: {
        business_verification: "status",
        verification_mode: "status_execution",
      },
    }),
    "status_execution"
  );
});

test("sandbox_post_presence aliases normalize", () => {
  assert.equal(
    resolveBusinessVerificationMode({
      variables: [],
      manifest: { business_verification: "qa_sandbox_post" },
    }),
    "sandbox_post_presence"
  );
  assert.equal(
    resolveBusinessVerificationMode({
      variables: [],
      manifest: { business_verification: "sandbox_post_presence" },
    }),
    "sandbox_post_presence"
  );
});

test("invalid verifier type fails closed", () => {
  const resolved = resolveBusinessVerification({
    variables: [],
    manifest: { business_verification: { mode: "status_execution" } },
  });
  assert.equal(resolved.ok, false);
  if (!resolved.ok) {
    assert.equal(resolved.code, "BUSINESS_VERIFICATION_INVALID");
  }
});

test("unknown result_type fails closed", () => {
  const resolved = resolveBusinessVerification({
    variables: [],
    manifest: { result_type: "unrecognized_kind" },
  });
  assert.equal(resolved.ok, false);
  if (!resolved.ok) {
    assert.equal(resolved.code, "BUSINESS_VERIFICATION_INVALID");
  }
});
