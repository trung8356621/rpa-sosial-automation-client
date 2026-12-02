import test from "node:test";
import assert from "node:assert/strict";
import { resolveBusinessVerificationMode } from "../src/main/jobs/business-verification.js";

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
