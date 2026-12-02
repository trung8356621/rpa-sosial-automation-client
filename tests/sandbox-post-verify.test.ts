import test from "node:test";
import assert from "node:assert/strict";
import {
  coerceAttachmentNames,
  verifySandboxGroupPost,
  verifySandboxGroupPostWithSettle,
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
    expectedAuthor: "Alex Morgan",
  });
  assert.equal(evidence.verified, false);
  assert.equal(evidence.evidence, "missing_expected_post_text");
});

test("fails closed without expected group", async () => {
  const evidence = await verifySandboxGroupPost({
    webContents: mockWc({}),
    postText: "hello",
    expectedAuthor: "Alex Morgan",
  });
  assert.equal(evidence.verified, false);
  assert.equal(evidence.evidence, "missing_expected_group");
});

test("fails closed without expected author when required", async () => {
  const evidence = await verifySandboxGroupPost({
    webContents: mockWc({}),
    postText: "hello",
    groupHint: "product-builders",
    requireAuthor: true,
  });
  assert.equal(evidence.verified, false);
  assert.equal(evidence.evidence, "missing_expected_author");
});

test("positive bound new post identity", async () => {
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
      author: "Alex Morgan",
    }),
    postText: "hello world",
    groupHint: "product-builders",
    expectedAuthor: "Alex Morgan",
    baselinePostIds: ["old-1"],
  });
  assert.equal(evidence.verified, true);
  assert.equal(evidence.post_id, "abc-123");
  assert.ok(evidence.post_url?.includes("/posts/abc-123"));
});

test("old baseline-only match is not success (probe returns no_new_bound_post)", async () => {
  const evidence = await verifySandboxGroupPost({
    webContents: mockWc({
      reason: "no_new_bound_post",
      matchCount: 0,
      textMatched: false,
      authorMatched: false,
      groupMatched: false,
      attachmentMatched: null,
      postPath: null,
      postId: null,
      group: null,
      author: null,
    }),
    postText: "dup",
    groupHint: "product-builders",
    expectedAuthor: "Alex Morgan",
    baselinePostIds: ["old"],
  });
  assert.equal(evidence.verified, false);
  assert.match(evidence.evidence, /no_new_bound_post/);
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
    expectedAuthor: "Alex Morgan",
    baselinePostIds: [],
  });
  assert.equal(evidence.verified, false);
  assert.equal(evidence.evidence, "ambiguous_multiple_posts");
});

test("author mismatch flag blocks success", async () => {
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
      author: "Other",
    }),
    postText: "hello",
    groupHint: "product-builders",
    expectedAuthor: "Alex Morgan",
    baselinePostIds: [],
  });
  assert.equal(evidence.verified, false);
});

test("coerceAttachmentNames handles array JSON and comma lists", () => {
  assert.deepEqual(coerceAttachmentNames(["a.png", "b.png"]), ["a.png", "b.png"]);
  assert.deepEqual(coerceAttachmentNames('["a.png","b.png"]'), ["a.png", "b.png"]);
  assert.deepEqual(coerceAttachmentNames("a.png,b.png"), ["a.png", "b.png"]);
  assert.deepEqual(
    coerceAttachmentNames(["D:/RPA-Master-Workspace/evidence/e23/round2/upload-one.png"]),
    ["upload-one.png"],
  );
});

test("verifySandboxGroupPostWithSettle polls until a new post is bound", async () => {
  let calls = 0;
  const wc = {
    getURL: () => "http://127.0.0.1:4174/facebook/groups/product-builders",
    executeJavaScript: async () => {
      calls += 1;
      if (calls < 3) {
        return {
          reason: "no_new_bound_post",
          matchCount: 0,
          textMatched: false,
          authorMatched: false,
          groupMatched: false,
          attachmentMatched: null,
          postPath: null,
          postId: null,
          group: null,
          author: null,
        };
      }
      return {
        reason: "ok",
        matchCount: 1,
        textMatched: true,
        authorMatched: true,
        groupMatched: true,
        attachmentMatched: null,
        postPath: "/facebook/groups/product-builders/posts/new-1",
        postId: "new-1",
        group: "product-builders",
        author: "Alex Morgan",
      };
    },
  } as never;
  const evidence = await verifySandboxGroupPostWithSettle({
    webContents: wc,
    postText: "hello",
    groupHint: "product-builders",
    expectedAuthor: "Alex Morgan",
    baselinePostIds: ["old"],
    timeoutMs: 2_000,
    intervalMs: 20,
  });
  assert.equal(evidence.verified, true);
  assert.equal(evidence.post_id, "new-1");
  assert.ok(calls >= 3);
});
