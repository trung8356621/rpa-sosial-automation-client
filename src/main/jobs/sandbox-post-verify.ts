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

export type SandboxBaselineSnapshot =
  | { ok: true; ids: string[] }
  | {
      ok: false;
      code: "BASELINE_READ_FAILED" | "BASELINE_INVALID" | "BASELINE_TIMEOUT";
      message: string;
    };

// Do not filter blanks here — invalid/empty ids must fail closed in validation
// rather than silently disappearing into a shorter "valid" list.
const BASELINE_PROBE = `(() => Array.from(document.querySelectorAll('article.card.post[data-post-id], article.post[data-post-id]'))
  .map((el) => el.getAttribute('data-post-id')))()`;

/**
 * Pre-submit Sandbox feed baseline. Distinguishes:
 * - ok + ids=[] → valid empty feed
 * - ok + ids=[...] → valid populated feed
 * - !ok → read failed / invalid / timeout (never represented as [])
 */
export async function snapshotSandboxBaseline(
  webContents: Pick<WebContents, "executeJavaScript">,
  opts?: { timeoutMs?: number }
): Promise<SandboxBaselineSnapshot> {
  const timeoutMs = Math.max(100, opts?.timeoutMs ?? 5_000);
  try {
    const raw = (await Promise.race([
      webContents.executeJavaScript(BASELINE_PROBE, true),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(Object.assign(new Error("baseline_timeout"), { code: "BASELINE_TIMEOUT" })), timeoutMs);
      }),
    ])) as unknown;
    if (!Array.isArray(raw)) {
      return {
        ok: false,
        code: "BASELINE_INVALID",
        message: `Baseline probe returned non-array (${typeof raw})`,
      };
    }
    // Strict: every element must already be a non-empty string post id.
    // Never String()-coerce numbers/null/objects into fake ids.
    const ids: string[] = [];
    for (let i = 0; i < raw.length; i++) {
      const item = raw[i];
      if (typeof item !== "string") {
        return {
          ok: false,
          code: "BASELINE_INVALID",
          message: `Baseline probe element[${i}] must be string (got ${item === null ? "null" : typeof item})`,
        };
      }
      const id = item.trim();
      if (!id || id !== item) {
        // Reject empty / whitespace-only / untrimmed sparse junk without silent filter.
        return {
          ok: false,
          code: "BASELINE_INVALID",
          message: `Baseline probe element[${i}] must be a non-empty trimmed post id`,
        };
      }
      ids.push(id);
    }
    return { ok: true, ids };
  } catch (err) {
    const code =
      err && typeof err === "object" && (err as { code?: string }).code === "BASELINE_TIMEOUT"
        ? ("BASELINE_TIMEOUT" as const)
        : ("BASELINE_READ_FAILED" as const);
    return {
      ok: false,
      code,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * @deprecated Prefer snapshotSandboxBaseline. Throws on read failure so callers
 * cannot confuse an error with a valid empty feed.
 */
export async function snapshotSandboxPostIds(
  webContents: Pick<WebContents, "executeJavaScript">,
  opts?: { timeoutMs?: number }
): Promise<string[]> {
  const snap = await snapshotSandboxBaseline(webContents, opts);
  if (!snap.ok) {
    throw new Error(`sandbox_baseline_${snap.code}:${snap.message}`);
  }
  return snap.ids;
}

/**
 * Fail-closed Sandbox-only Group post presence check.
 * Evidence must bind to one article whose data-post-id matches permalink identity,
 * and (when baseline provided) must be a post created after the baseline snapshot.
 */
export async function verifySandboxGroupPost(params: {
  webContents: WebContents;
  postText: string;
  groupHint?: string | null;
  expectedAuthor?: string | null;
  attachmentNames?: string[];
  /** Post IDs observed before Submit — required for new-post proof when provided. */
  baselinePostIds?: string[] | null;
  /**
   * When true, baseline was required but unavailable/invalid.
   * Fail closed — never treat as empty baseline that would accept old posts.
   */
  baselineUnavailable?: boolean;
  baselineUnavailableReason?: string | null;
  /** When true (default for Campaign), missing expectedAuthor fails closed. */
  requireAuthor?: boolean;
}): Promise<SandboxPostEvidence> {
  const expected = params.postText.trim();
  const groupHint = (params.groupHint || "").trim();
  const expectedAuthor = (params.expectedAuthor || "").trim();
  const requireAuthor = params.requireAuthor !== false;
  const attachments = (params.attachmentNames || []).map((n) => n.trim()).filter(Boolean);
  const baseline = new Set((params.baselinePostIds || []).map((x) => String(x).trim()).filter(Boolean));
  const useBaseline = params.baselinePostIds != null && params.baselineUnavailable !== true;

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
    author_matched: requireAuthor || expectedAuthor ? false : null,
    group_matched: groupHint ? false : null,
    attachment_matched: attachments.length ? false : null,
    match_count: 0,
    page_url: pageUrl,
    evidence,
    ...extras,
  });

  if (!expected) return empty("missing_expected_post_text");
  if (!groupHint) return empty("missing_expected_group");
  if (requireAuthor && !expectedAuthor) return empty("missing_expected_author");
  if (params.baselineUnavailable) {
    return empty(
      `baseline_unavailable:${(params.baselineUnavailableReason || "read_failed").slice(0, 160)}`,
    );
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
        const baseline = new Set(${JSON.stringify([...baseline])});
        const useBaseline = ${JSON.stringify(useBaseline)};
        const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
        const want = norm(expected);
        const wantGroup = norm(groupHint);
        const wantAuthor = norm(expectedAuthor);

        const articles = Array.from(document.querySelectorAll('article.card.post[data-post-id], article.post[data-post-id]'));
        const matches = [];
        let attachmentNearMiss = null;

        for (const article of articles) {
          const cardId = (article.getAttribute('data-post-id') || '').trim();
          if (!cardId) continue;
          if (useBaseline && baseline.has(cardId)) continue;

          const textNode = article.querySelector('.published-part') || article;
          const cardText = norm(textNode.innerText || '');
          if (!want || !cardText.includes(want)) continue;

          const permalink = article.querySelector('a[aria-label="Post permalink"]');
          if (!permalink) continue;
          const href = permalink.getAttribute('href') || '';
          let postPath = null;
          let postId = null;
          let group = null;
          try {
            const u = new URL(href, location.origin);
            if (u.origin !== location.origin) continue;
            postPath = u.pathname + u.search;
            const m = u.pathname.match(/\\/groups\\/([^/]+)\\/posts\\/([^/]+)/);
            if (m) {
              group = decodeURIComponent(m[1]);
              postId = decodeURIComponent(m[2]);
            }
          } catch (_) { continue; }
          // Permalink identity must equal the card's canonical data-post-id.
          if (!postId || !group || !postPath || postId !== cardId) continue;
          if (wantGroup && norm(group) !== wantGroup) continue;

          let author = null;
          const identityStrong = article.querySelector('.identity strong');
          if (identityStrong) author = (identityStrong.textContent || '').trim();
          if (!author) {
            const identityLink = article.querySelector('.identity a.post-link');
            if (identityLink) author = (identityLink.textContent || '').trim();
          }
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
            if (!attachmentMatched) {
              if (!attachmentNearMiss) {
                attachmentNearMiss = { postPath, postId, group, author, attachmentMatched: false };
              }
              continue;
            }
          }

          matches.push({ postPath, postId, group, author, attachmentMatched });
        }

        if (matches.length === 0) {
          if (attachmentNearMiss) {
            return {
              matchCount: 0,
              textMatched: true,
              authorMatched: wantAuthor ? true : null,
              groupMatched: true,
              attachmentMatched: false,
              postPath: attachmentNearMiss.postPath,
              postId: attachmentNearMiss.postId,
              group: attachmentNearMiss.group,
              author: attachmentNearMiss.author,
              reason: 'attachment_mismatch',
            };
          }
          return {
            matchCount: 0,
            textMatched: false,
            authorMatched: wantAuthor ? false : null,
            groupMatched: wantGroup ? false : null,
            attachmentMatched: attachments.length ? false : null,
            postPath: null, postId: null, group: null, author: null,
            reason: useBaseline ? 'no_new_bound_post' : 'no_bound_post',
          };
        }
        if (matches.length > 1) {
          return {
            matchCount: matches.length,
            textMatched: true,
            authorMatched: wantAuthor ? true : null,
            groupMatched: true,
            attachmentMatched: attachments.length ? true : null,
            postPath: null, postId: null, group: null, author: null,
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

/**
 * Poll Sandbox post presence after Submit.
 * Publish can close the composer a beat after the ORC click is dispatched; a single
 * immediate probe falsely returns no_new_bound_post. Does not re-click or retry actions.
 */
export async function verifySandboxGroupPostWithSettle(
  params: Parameters<typeof verifySandboxGroupPost>[0] & {
    timeoutMs?: number;
    intervalMs?: number;
  }
): Promise<SandboxPostEvidence> {
  const timeoutMs = Math.max(500, params.timeoutMs ?? 8_000);
  const intervalMs = Math.max(50, params.intervalMs ?? 250);
  const deadline = Date.now() + timeoutMs;
  let last = await verifySandboxGroupPost(params);
  while (!last.verified && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, intervalMs));
    last = await verifySandboxGroupPost(params);
  }
  return last;
}

/** Coerce Campaign media binding (array, JSON array string, or comma list) to file names. */
export function coerceAttachmentNames(raw: unknown): string[] {
  const toBase = (value: string): string => {
    const trimmed = value.trim().replace(/^["']|["']$/g, "");
    if (!trimmed) return "";
    // Campaign often passes absolute paths; Sandbox aria-labels use the leaf name.
    const leaf = trimmed.split(/[/\\]/).pop() || trimmed;
    return leaf.trim();
  };
  if (Array.isArray(raw)) {
    return raw.map((x) => toBase(String(x))).filter(Boolean);
  }
  if (typeof raw !== "string") return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.map((x) => toBase(String(x))).filter(Boolean);
      }
    } catch {
      /* fall through */
    }
  }
  return trimmed
    .split(/[,;]/)
    .map((s) => toBase(s))
    .filter(Boolean);
}
