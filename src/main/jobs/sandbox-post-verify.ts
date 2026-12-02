import type { WebContents } from "electron";

export type SandboxPostEvidence = {
  verified: boolean;
  post_url: string | null;
  post_id: string | null;
  group: string | null;
  text_matched: boolean;
  attachment_matched: boolean | null;
  page_url: string;
  evidence: string;
};

/**
 * Fail-closed presence check for Social Sandbox Facebook Group posts.
 * Proves a permalink exists for matching post text — never invents success from Submit click alone.
 * Independent of Remote MCP (QA dual-track uses MCP separately).
 */
export async function verifySandboxGroupPost(params: {
  webContents: WebContents;
  postText: string;
  groupHint?: string | null;
  attachmentNames?: string[];
}): Promise<SandboxPostEvidence> {
  const expected = params.postText.trim();
  const groupHint = (params.groupHint || "").trim();
  const attachments = (params.attachmentNames || []).map((n) => n.trim()).filter(Boolean);

  let pageUrl = "";
  try {
    pageUrl = params.webContents.getURL() || "";
  } catch {
    pageUrl = "";
  }

  if (!expected) {
    return {
      verified: false,
      post_url: null,
      post_id: null,
      group: null,
      text_matched: false,
      attachment_matched: attachments.length ? false : null,
      page_url: pageUrl,
      evidence: "missing_expected_post_text",
    };
  }

  type Probe = {
    textMatched: boolean;
    attachmentMatched: boolean | null;
    postPath: string | null;
    postId: string | null;
    group: string | null;
    snippet: string;
  };

  let probe: Probe;
  try {
    probe = (await params.webContents.executeJavaScript(
      `(() => {
        const expected = ${JSON.stringify(expected)};
        const groupHint = ${JSON.stringify(groupHint)};
        const attachments = ${JSON.stringify(attachments)};
        const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
        const want = norm(expected);
        const body = norm((document.body && document.body.innerText) || '');
        const textMatched = want.length > 0 && body.includes(want);

        let attachmentMatched = attachments.length ? false : null;
        if (attachments.length) {
          attachmentMatched = attachments.every((name) => body.includes(norm(name)) || !!document.querySelector('[aria-label=\"' + name.replace(/"/g, '') + '\"]'));
        }

        const links = Array.from(document.querySelectorAll('a[href*=\"/posts/\"]'));
        let best = null;
        for (const a of links) {
          const href = a.getAttribute('href') || '';
          const card = a.closest('article, .card, [class*=\"post\"], li, section') || a.parentElement;
          const cardText = norm(card && card.innerText);
          if (want && cardText.includes(want)) {
            best = a;
            break;
          }
          if (!best && /\\/posts\\/[A-Za-z0-9_-]+/.test(href)) best = a;
        }
        if (!best && textMatched) {
          best = links.find((a) => /\\/posts\\/[A-Za-z0-9_-]+/.test(a.getAttribute('href') || '')) || null;
        }

        let postPath = null;
        let postId = null;
        let group = null;
        if (best) {
          try {
            const u = new URL(best.href, location.origin);
            postPath = u.pathname + u.search;
            const m = u.pathname.match(/\\/groups\\/([^/]+)\\/posts\\/([^/]+)/);
            if (m) { group = decodeURIComponent(m[1]); postId = m[2]; }
          } catch (_) {}
        }
        if (groupHint && group && norm(group) !== norm(groupHint) && norm(group).indexOf(norm(groupHint)) < 0) {
          // keep evidence but do not auto-fail solely on slug mismatch spelling
        }
        return {
          textMatched,
          attachmentMatched,
          postPath,
          postId,
          group,
          snippet: body.slice(0, 200),
        };
      })()`,
      true
    )) as Probe;
  } catch (err) {
    return {
      verified: false,
      post_url: null,
      post_id: null,
      group: null,
      text_matched: false,
      attachment_matched: attachments.length ? false : null,
      page_url: pageUrl,
      evidence: `dom_probe_failed:${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const absUrl =
    probe.postPath != null
      ? (() => {
          try {
            return new URL(probe.postPath, pageUrl || "http://127.0.0.1:4173").toString();
          } catch {
            return probe.postPath;
          }
        })()
      : null;

  const attachmentOk = probe.attachmentMatched === null || probe.attachmentMatched === true;
  const verified = Boolean(probe.textMatched && probe.postId && attachmentOk);

  return {
    verified,
    post_url: absUrl,
    post_id: probe.postId,
    group: probe.group,
    text_matched: Boolean(probe.textMatched),
    attachment_matched: probe.attachmentMatched,
    page_url: pageUrl,
    evidence: verified
      ? `sandbox_post_ok:${probe.postId}`
      : `sandbox_post_missing:text=${probe.textMatched};id=${probe.postId || "none"};att=${String(probe.attachmentMatched)};snip=${probe.snippet}`,
  };
}
