import type { WebContents } from "electron";

function parsePostPath(path: string) {
  const facebook = /^\/facebook\/groups\/([a-zA-Z0-9_-]+)\/posts\/([a-zA-Z0-9_-]+)$/.exec(path);
  if (facebook) return { platform: "facebook", scope: facebook[1], group: facebook[1], postId: facebook[2] } as const;
  const linkedin = /^\/linkedin\/feed\/update\/([a-zA-Z0-9_-]+)$/.exec(path);
  if (linkedin) return { platform: "linkedin", scope: "linkedin", group: null, postId: linkedin[1] } as const;
  const threads = /^\/threads\/@([a-zA-Z0-9_-]+)\/post\/([a-zA-Z0-9_-]+)$/.exec(path);
  if (threads) return { platform: "threads", scope: threads[1], group: null, postId: threads[2] } as const;
  return null;
}

export function resolveKnownPostTarget(input: unknown, siteUrl: string | undefined, siteKey: string | undefined, actionUrl?: string) {
  if (!input || typeof input !== "object" || !siteUrl || !siteKey) return null;
  const fields = input as Record<string, unknown>;
  if (typeof fields.target_permalink !== "string" || typeof fields.target_post !== "string") return null;
  try {
    const url = new URL(fields.target_permalink);
    const site = new URL(siteUrl);
    const post = parsePostPath(url.pathname);
    if (!post) return null;
    const scopeFrom = (pathname: string) => {
      if (post.platform === "facebook") return /^\/facebook\/groups\/([a-zA-Z0-9_-]+)(?:\/|$)/.exec(pathname)?.[1];
      if (post.platform === "threads") return /^\/threads\/@([a-zA-Z0-9_-]+)(?:\/|$)/.exec(pathname)?.[1];
      return /^\/linkedin(?:\/|$)/.test(pathname) ? "linkedin" : undefined;
    };
    const action = actionUrl ? new URL(actionUrl) : null;
    if (action && (action.origin !== site.origin || action.username || action.password)) return null;
    const boundScope = scopeFrom(site.pathname) ?? (action && scopeFrom(action.pathname));
    if (action && scopeFrom(action.pathname) !== boundScope) return null;
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.username || url.password ||
        url.origin !== site.origin || post.scope !== boundScope || post.postId !== fields.target_post) return null;
    return { url: url.origin + url.pathname, platform: post.platform, group: post.group, postId: post.postId, siteKey };
  } catch {
    return null;
  }
}

type Target = NonNullable<ReturnType<typeof resolveKnownPostTarget>>;
type Comment = { comment_id: string; parent_comment_id: string | null; content: string | null };

// This function runs in Electron's isolated world and reads the scoped rendered detail view.
function scanDetail(target: Target) {
  const dialogs = document.querySelectorAll("dialog[open].post-dialog");
  if (dialogs.length > 1) return { kind: "identity" } as const;
  const dialog = dialogs[0];
  const posts = dialog?.querySelectorAll<HTMLElement>("article[data-post-id]");
  if (location.origin + location.pathname !== target.url) return { kind: "identity" } as const;
  if (!posts?.length) {
    return { kind: dialog?.getAttribute("aria-label") === "Post unavailable" ? "missing" : "pending" } as const;
  }
  const post = posts[0];
  const permalink = post.querySelector<HTMLAnchorElement>('a[aria-label="Post permalink"]');
  if (posts.length !== 1 || post.dataset.postId !== target.postId ||
      !permalink || permalink.origin + permalink.pathname !== target.url) return { kind: "identity" } as const;

  const text = (node: Element | null | undefined) => node?.textContent?.trim() || null;
  const contents = [...post.querySelectorAll(".published-part .post-text")].map(text).filter(Boolean);
  const comments: Comment[] = [];
  const seen = new Set<string>();
  const nodes = post.querySelectorAll<HTMLElement>("[data-comment-id]");
  for (const row of nodes) {
    const id = row.dataset.commentId;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const parent = row.parentElement?.closest<HTMLElement>("[data-comment-id]");
    comments.push({ comment_id: id, parent_comment_id: parent?.dataset.commentId ?? null, content: text(row.querySelector(".post-text")) });
  }
  const visible = (button: HTMLButtonElement) => !button.disabled && button.getClientRects().length > 0;
  const expansion = [...post.querySelectorAll<HTMLButtonElement>(".comment-list button")].find(
    (button) => visible(button) && button.getAttribute("aria-expanded") === "false" && /^View replies · \d+$/.test(text(button) ?? "")
  );
  const more = [...post.querySelectorAll<HTMLButtonElement>(".comment-list > button")].find(
    (button) => visible(button) && text(button) === "Load more comments"
  );
  if (expansion) expansion.click();
  else if (more) more.scrollIntoView({ block: "nearest" });
  const metric = [...post.querySelectorAll(".post-actions button")].map(text)
    .map((label) => /^(?:Comments?|Repl(?:y|ies)) · (\d+)$/.exec(label ?? "")).find(Boolean);
  return {
    kind: "observed",
    post: {
      content: contents.length ? contents.join("\n\n") : null,
      author: text(post.querySelector(".identity strong")),
      published_at: post.querySelector("time")?.getAttribute("datetime") ?? null,
      metrics: { comment_count: metric ? Number(metric[1]) : null, reaction_count: null, share_count: null },
    },
    comments,
    incomplete: Boolean(expansion || more || nodes.length !== comments.length || !post.querySelector(".comment-list")),
  } as const;
}

export async function collectKnownPost(webContents: WebContents, target: Target, signal: AbortSignal) {
  const records = new Map<string, Comment>();
  let observed: Extract<ReturnType<typeof scanDetail>, { kind: "observed" }> | undefined;
  let coverage = "partial";
  let reason = "scan_limit";
  let conflict = false;
  for (let scan = 0; scan < 24; scan++) {
    signal.throwIfAborted();
    const snapshot: ReturnType<typeof scanDetail> = await webContents.executeJavaScriptInIsolatedWorld(1004, [{
      code: `(${scanDetail.toString()})(${JSON.stringify(target)})`,
    }]);
    if (snapshot.kind === "missing" || snapshot.kind === "identity") return { kind: snapshot.kind } as const;
    if (snapshot.kind === "observed") {
      observed = snapshot;
      for (const row of snapshot.comments.slice(0, 250)) {
        const previous = records.get(row.comment_id);
        if (previous && previous.parent_comment_id !== row.parent_comment_id) conflict = true;
        else if (records.size < 250 || previous) records.set(row.comment_id, row);
      }
      if (conflict || records.size >= 250) {
        reason = conflict ? "conflicting_comment_identity" : "record_limit";
        break;
      }
      if (!snapshot.incomplete) {
        coverage = "complete";
        reason = "end_of_thread";
        break;
      }
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 180));
  }
  signal.throwIfAborted();
  if (!observed) return { kind: "unavailable" } as const;
  return {
    kind: "collected",
    data: {
      version: 1, platform: target.platform, site_key: target.siteKey, group: target.group,
      post_id: target.postId, permalink: target.url, observed_at: new Date().toISOString(),
      status: coverage, coverage: { comments: coverage, stop_reason: reason },
      post: observed.post, comments: [...records.values()],
    },
  } as const;
}
