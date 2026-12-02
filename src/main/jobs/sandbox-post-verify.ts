import type { WebContents } from "electron";

export type SandboxPostEvidence = {
  verified: boolean;
  post_url: string | null;
  post_id: string | null;
  group: string | null;
  author: string | null;
  text_matched: boolean;
  author_matched: boolean | null;
  group_matched: boolean | null;
  attachment_matched: boolean | null;
  match_count: number;
  page_url: string;
  evidence: string;
};

/**
 * Fail-closed Sandbox-only Group post presence check.
 * All evidence (text, author, group, media, permalink) must bind to the same article card.
 * Never invents success from Submit click, page-wide text, or unrelated permalinks.
 */
export async function verifySandboxGroupPost(params: {
  webContents: WebContents;
  postText: string;
  groupHint?: string | null;
  expectedAuthor?: string | null;
  attachmentNames?: string[];
}): Promise<SandboxPostEvidence> {
  const expected = params.postText.trim();
  const groupHint = (params.groupHint || "").trim();
  const expectedAuthor = (params.expectedAuthor || "").trim();
  const attachments = (params.attachmentNames || []).map((n) => n.trim()).filter(Boolean);

  let pageUrl = "";
  try {
    pageUrl = params.webContents.getURL() || "";
  } catch {
    pageUrl = "";
  }

  const empty = (
    evidence: string,
    extras?: Partial<SandboxPostEvidence>
  ): SandboxPostEvidence => ({
    verified: false,
    post_url: null,
    post_id: null,
    group: null,
    author: null,
    text_matched: false,
    author_matched: expectedAuthor ? false : null,
    group_matched: groupHint ? false : null,
    attachment_matched: attachments.length ? false : null,
    match_count: 0,
    page_url: pageUrl,
    evidence,
    ...extras,
  });

  if (!expected) {
    return empty("missing_expected_post_text");
  }
  if (!groupHint) {
    return empty("missing_expected_group");
  }

  type Probe = {
    matchCount: number;
    textMatched: boolean;
    authorMatched: boolean | null;
    groupMatched: boolean | null;
    attachmentMatched: boolean | null;
    postPath: string | null;
    postId: string | null;
    group: string | null;
    author: string | null;
    reason: string;
  };

  let probe: Probe;
  try {
    probe = (await params.webContents.executeJavaScript(
      `(() => {
        const expected = ${JSON.stringify(expected)};
        const groupHint = ${JSON.stringify(groupHint)};
        const expectedAuthor = ${JSON.stringify(expectedAuthor)};
        const attachments = ${JSON.stringify(attachments)};
        const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
        const want = norm(expected);
        const wantGroup = norm(groupHint);
        const wantAuthor = norm(expectedAuthor);

        const articles = Array.from(document.querySelectorAll('article.card.post, article.post, article[data-post-id]'));
        const matches = [];

        for (const article of articles) {
          const textNode = article.querySelector('.published-part, .ProseMirror, [class*="published"]') || article;
          const cardText = norm(textNode.innerText || article.innerText);
          // Exact phrase must live inside this post card — never page-wide body.
          if (!want || !cardText.includes(want)) continue;

          const permalink = article.querySelector('a[aria-label="Post permalink"], a.post-link[href*="/posts/"]');
          const href = permalink ? (permalink.getAttribute('href') || '') : '';
          let postPath = null;
          let postId = null;
          let group = null;
          try {
            if (href) {
              const u = new URL(href, location.origin);
              if (u.origin !== location.origin) continue;
              postPath = u.pathname + u.search;
              const m = u.pathname.match(/\\/groups\\/([^/]+)\\/posts\\/([^/]+)/);
              if (m) {
                group = decodeURIComponent(m[1]);
                postId = decodeURIComponent(m[2]);
              }
            }
          } catch (_) { continue; }
          if (!postId || !group || !postPath) continue;
          if (wantGroup && norm(group) !== wantGroup) continue;

          let author = null;
          const identity = article.querySelector('.identity strong, .identity a.post-link');
          if (identity) author = (identity.textContent || '').trim();
          if (article.querySelector('.identity') && /anonymous/i.test(article.querySelector('.identity').innerText || '')) {
            author = 'Anonymous member';
          }
          if (wantAuthor) {
            if (!author || norm(author) !== wantAuthor) continue;
          }

          let attachmentMatched = attachments.length ? false : null;
          if (attachments.length) {
            const mediaRoot = article.querySelector('.attachments, .published-part') || article;
            const labels = Array.from(mediaRoot.querySelectorAll('[aria-label], img, video'))
              .map((el) => norm(el.getAttribute('aria-label') || el.getAttribute('alt') || ''));
            const mediaText = norm(mediaRoot.innerText || '');
            attachmentMatched = attachments.every((name) => {
              const n = norm(name);
              return labels.some((l) => l === n || l.includes(n)) || mediaText.includes(n);
            });
            if (!attachmentMatched) continue;
          }

          matches.push({
            postPath,
            postId,
            group,
            author,
            attachmentMatched,
          });
        }

        if (matches.length === 0) {
          return {
            matchCount: 0,
            textMatched: false,
            authorMatched: wantAuthor ? false : null,
            groupMatched: wantGroup ? false : null,
            attachmentMatched: attachments.length ? false : null,
            postPath: null,
            postId: null,
            group: null,
            author: null,
            reason: 'no_bound_post',
          };
        }
        if (matches.length > 1) {
          return {
            matchCount: matches.length,
            textMatched: true,
            authorMatched: wantAuthor ? true : null,
            groupMatched: true,
            attachmentMatched: attachments.length ? true : null,
            postPath: null,
            postId: null,
            group: null,
            author: null,
            reason: 'ambiguous_multiple_posts',
          };
        }

        const only = matches[0];
        return {
          matchCount: 1,
          textMatched: true,
          authorMatched: wantAuthor ? true : null,
          groupMatched: true,
          attachmentMatched: only.attachmentMatched,
          postPath: only.postPath,
          postId: only.postId,
          group: only.group,
          author: only.author,
          reason: 'ok',
        };
      })()`,
      true
    )) as Probe;
  } catch (err) {
    return empty(`dom_probe_failed:${err instanceof Error ? err.message : String(err)}`);
  }

  if (probe.reason === "ambiguous_multiple_posts") {
    return empty("ambiguous_multiple_posts", {
      text_matched: true,
      author_matched: probe.authorMatched,
      group_matched: probe.groupMatched,
      attachment_matched: probe.attachmentMatched,
      match_count: probe.matchCount,
    });
  }

  const absUrl =
    probe.postPath != null
      ? (() => {
          try {
            return new URL(probe.postPath, pageUrl || "http://127.0.0.1:4174").toString();
          } catch {
            return probe.postPath;
          }
        })()
      : null;

  const verified = Boolean(
    probe.reason === "ok" &&
      probe.textMatched &&
      probe.postId &&
      probe.group &&
      probe.groupMatched !== false &&
      probe.authorMatched !== false &&
      (probe.attachmentMatched === null || probe.attachmentMatched === true) &&
      absUrl
  );

  return {
    verified,
    post_url: verified ? absUrl : null,
    post_id: verified ? probe.postId : null,
    group: verified ? probe.group : probe.group,
    author: probe.author,
    text_matched: Boolean(probe.textMatched),
    author_matched: probe.authorMatched,
    group_matched: probe.groupMatched,
    attachment_matched: probe.attachmentMatched,
    match_count: probe.matchCount,
    page_url: pageUrl,
    evidence: verified
      ? `sandbox_post_ok:${probe.postId}`
      : `sandbox_post_missing:reason=${probe.reason};text=${probe.textMatched};group=${probe.groupMatched};author=${probe.authorMatched};id=${probe.postId || "none"};att=${String(probe.attachmentMatched)};matches=${probe.matchCount}`,
  };
}

/** Coerce Campaign media binding (array, JSON array string, or comma list) to file names. */
export function coerceAttachmentNames(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x).trim()).filter(Boolean);
  }
  if (typeof raw !== "string") return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.map((x) => String(x).trim()).filter(Boolean);
      }
    } catch {
      /* fall through to delimiter split */
    }
  }
  return trimmed
    .split(/[,;]/)
    .map((s) => s.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}
