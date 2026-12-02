import test from "node:test";
import assert from "node:assert/strict";
import { verifySandboxGroupPost } from "../src/main/jobs/sandbox-post-verify.js";

test("verifySandboxGroupPost fails closed without expected text", async () => {
  const evidence = await verifySandboxGroupPost({
    webContents: {
      getURL: () => "http://127.0.0.1:4173/facebook/groups/product-builders",
      executeJavaScript: async () => {
        throw new Error("should not run");
      },
    } as never,
    postText: "  ",
  });
  assert.equal(evidence.verified, false);
  assert.equal(evidence.evidence, "missing_expected_post_text");
});

test("verifySandboxGroupPost maps DOM probe to post identity", async () => {
  const evidence = await verifySandboxGroupPost({
    webContents: {
      getURL: () => "http://127.0.0.1:4173/facebook/groups/product-builders",
      executeJavaScript: async () => ({
        textMatched: true,
        attachmentMatched: null,
        postPath: "/facebook/groups/product-builders/posts/abc-123",
        postId: "abc-123",
        group: "product-builders",
        snippet: "hello",
      }),
    } as never,
    postText: "hello world",
  });
  assert.equal(evidence.verified, true);
  assert.equal(evidence.post_id, "abc-123");
  assert.ok(evidence.post_url?.includes("/posts/abc-123"));
  assert.equal(evidence.group, "product-builders");
});

test("verifySandboxGroupPost rejects when text matched but permalink missing", async () => {
  const evidence = await verifySandboxGroupPost({
    webContents: {
      getURL: () => "http://127.0.0.1:4173/facebook/groups/product-builders",
      executeJavaScript: async () => ({
        textMatched: true,
        attachmentMatched: null,
        postPath: null,
        postId: null,
        group: null,
        snippet: "hello",
      }),
    } as never,
    postText: "hello",
  });
  assert.equal(evidence.verified, false);
  assert.match(evidence.evidence, /sandbox_post_missing/);
});
