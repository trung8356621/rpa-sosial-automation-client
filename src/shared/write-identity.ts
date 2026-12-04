export type IdentityReference = string | { variable: string };

export type WriteIdentity = {
  version: 1;
  permalink: IdentityReference;
  postId: IdentityReference;
  parentId: IdentityReference | null;
};

export type BoundWriteIdentity = {
  version: 1;
  permalink: string;
  postId: string;
  parentId: string | null;
};

export const WRITE_IDENTITY_ERROR = "WRITE_IDENTITY_UNVERIFIED";

export function validateWriteIdentity(value: unknown, action: string): asserts value is WriteIdentity {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !["CLICK_AND_TYPE", "CLICK_TARGET"].includes(action)) throw new Error(WRITE_IDENTITY_ERROR);
  const record = value as Record<string, unknown>;
  const reference = (item: unknown) => typeof item === "string" ? item.trim().length > 0 :
    item !== null && typeof item === "object" && !Array.isArray(item) &&
    Object.keys(item).length === 1 &&
    typeof (item as { variable?: unknown }).variable === "string" &&
    /^[A-Za-z_][A-Za-z0-9_]*$/.test((item as { variable: string }).variable);
  if (Object.keys(record).length !== 4 || record.version !== 1 ||
      !reference(record.permalink) || !reference(record.postId) ||
      !(record.parentId === null || reference(record.parentId))) throw new Error(WRITE_IDENTITY_ERROR);
}

export function bindWriteIdentity(value: unknown, action: string, values: Readonly<Record<string, unknown>>): BoundWriteIdentity {
  validateWriteIdentity(value, action);
  const read = (ref: IdentityReference) => {
    const result = typeof ref === "string" ? ref :
      Object.hasOwn(values, ref.variable) ? values[ref.variable] : null;
    if (typeof result !== "string" || !result || result !== result.trim() || result.length > 2048)
      throw new Error(WRITE_IDENTITY_ERROR);
    return result;
  };
  const permalink = read(value.permalink);
  const url = new URL(permalink);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash || url.search || url.pathname === "/")
    throw new Error(WRITE_IDENTITY_ERROR);
  return { version: 1, permalink: url.href, postId: read(value.postId),
    parentId: value.parentId === null ? null : read(value.parentId) };
}

type Point = { x: number; y: number };
type Phase = "input-hit" | "focused-input" | "submit";

/** Runs in an isolated world. The DOM confirms scope for a point chosen by ORC. */
export function writeIdentityMatches(expected: BoundWriteIdentity, point: Point, phase: Phase): boolean {
  const actual = new URL(location.href);
  const permalink = new URL(expected.permalink);
  if (window !== window.top || actual.origin !== permalink.origin ||
      actual.pathname !== permalink.pathname) return false;

  const hit = document.elementFromPoint(point.x, point.y);
  const post = hit?.closest("[data-post-id]");
  if (!hit || !post || post.getAttribute("data-post-id") !== expected.postId) return false;
  const canonicalLink = Array.from(post.querySelectorAll<HTMLAnchorElement>("a[href]")).some(link => {
    const url = new URL(link.href);
    return url.origin === permalink.origin && url.pathname === permalink.pathname;
  });
  if (!canonicalLink) return false;
  const root = post.closest('[role="dialog"], dialog[open]') ?? document;
  const sameId = (scope: ParentNode, selector: string, attribute: string, id: string) =>
    Array.from(scope.querySelectorAll(selector)).filter(node => node.getAttribute(attribute) === id);
  if (sameId(root, "[data-post-id]", "data-post-id", expected.postId).length !== 1) return false;

  const parent = hit.closest("[data-comment-id]");
  if (expected.parentId === null ? parent !== null :
      !parent || parent.getAttribute("data-comment-id") !== expected.parentId ||
      !post.contains(parent) ||
      sameId(post, "[data-comment-id]", "data-comment-id", expected.parentId).length !== 1) return false;

  const form = hit.closest("form");
  if (!form || !(parent ?? post).contains(form)) return false;
  if (phase === "submit") {
    const control = hit.closest("button, input");
    return (control instanceof HTMLButtonElement || control instanceof HTMLInputElement) &&
      control.type === "submit" && control.form === form && !control.disabled;
  }
  const editor = hit.closest('input, textarea, [contenteditable]:not([contenteditable="false"])');
  if (!(editor instanceof HTMLInputElement || editor instanceof HTMLTextAreaElement ||
      (editor instanceof HTMLElement && editor.isContentEditable))) return false;
  return phase === "input-hit" || (document.hasFocus() && document.activeElement === editor);
}

export function identityProbe(identity: BoundWriteIdentity, point: Point, phase: Phase): string {
  return `(${writeIdentityMatches.toString()})(${JSON.stringify(identity)}, ${JSON.stringify(point)}, ${JSON.stringify(phase)})`;
}
