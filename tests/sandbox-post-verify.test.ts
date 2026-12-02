import test from "node:test";
import assert from "node:assert/strict";
import {
  coerceAttachmentNames,
  verifySandboxGroupPost,
} from "../src/main/jobs/sandbox-post-verify.js";

function mockWc(probe: Record<string, unknown>, pageUrl =
  "http://127.0.0.1:4174/facebook/groups/product-builders") {
  return {
    getURL: () => pageUrl,
    executeJavaScript: async () => probe,
  } as never;
}

test("fails closed without expected text", async () => {
  const evidence = await verifySandboxGroupPost({
    webContents: mockWc({}),
    postText: "  ",
    groupHint: "product-builders",
  });
  assert.equal(evidence.verified, false);
  assert.equal(evidence.evidence, "missing_expected_post_text");
});

test("fails closed without expected group", async () => {
  const evidence = await verifySandboxGroupPost({
    webContents: mockWc({}),
    postText: "hello",
  });
  assert.equal(evidence.verified, false);
  assert.equal(evidence.evidence, "missing_expected_group");
});

test("positive bound post identity", async () => {
  const evidence = await verifySandboxGroupPost({
    webContents: mockWc({
      reason: "ok",
      matchCount: 1,
      textMatched: true,
      authorMatched: true,
      groupMatched: true,
      attachmentMatched: null,
      postPath: "/facebook/groups/product-builders/posts/abc-123",
      postId: "abc-123",
      group: "product-builders",
      author: "Avery Aster",
    }),
    postText: "hello world",
    groupHint: "product-builders",
    expectedAuthor: "Avery Aster",
  });
  assert.equal(evidence.verified, true);
  assert.equal(evidence.post_id, "abc-123");
  assert.ok(evidence.post_url?.includes("/posts/abc-123"));
  assert.equal(evidence.group, "product-builders");
  assert.equal(evidence.author, "Avery Aster");
});

test("rejects missing permalink / no bound post", async () => {
  const evidence = await verifySandboxGroupPost({
    webContents: mockWc({
      reason: "no_bound_post",
      matchCount: 0,
      textMatched: false,
      authorMatched: null,
      groupMatched: false,
      attachmentMatched: null,
      postPath: null,
      postId: null,
      group: null,
      author: null,
    }),
    postText: "hello",
    groupHint: "product-builders",
  });
  assert.equal(evidence.verified, false);
  assert.match(evidence.evidence, /sandbox_post_missing/);
});

test("ambiguous multiple posts is not success", async () => {
  const evidence = await verifySandboxGroupPost({
    webContents: mockWc({
      reason: "ambiguous_multiple_posts",
      matchCount: 2,
      textMatched: true,
      authorMatched: true,
      groupMatched: true,
      attachmentMatched: null,
      postPath: null,
      postId: null,
      group: null,
      author: null,
    }),
    postText: "dup",
    groupHint: "product-builders",
  });
  assert.equal(evidence.verified, false);
  assert.equal(evidence.evidence, "ambiguous_multiple_posts");
  assert.equal(evidence.match_count, 2);
});

test("author mismatch flag blocks success even with permalink", async () => {
  const evidence = await verifySandboxGroupPost({
    webContents: mockWc({
      reason: "ok",
      matchCount: 1,
      textMatched: true,
      authorMatched: false,
      groupMatched: true,
      attachmentMatched: null,
      postPath: "/facebook/groups/product-builders/posts/x",
      postId: "x",
      group: "product-builders",
      author: "Blake Brook",
    }),
    postText: "hello",
    groupHint: "product-builders",
    expectedAuthor: "Avery Aster",
  });
  assert.equal(evidence.verified, false);
});

test("coerceAttachmentNames handles array JSON and comma lists", () => {
  assert.deepEqual(coerceAttachmentNames(["a.png", "b.png"]), ["a.png", "b.png"]);
  assert.deepEqual(coerceAttachmentNames('["a.png","b.png"]'), ["a.png", "b.png"]);
  assert.deepEqual(coerceAttachmentNames("a.png,b.png"), ["a.png", "b.png"]);
  assert.deepEqual(coerceAttachmentNames(""), []);
});
