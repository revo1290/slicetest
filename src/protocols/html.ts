/** Reading an HTML response the way a person sees it: without the scripts a framework ships next to the markup. */

// Not rendered: a framework's payload (`self.__next_f.push(...)`) and styles hold text the page never shows.
const RAW = ["script", "style", "template"];
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const NOT_CONTENT = new Set(["html", "head", "body", "title", "meta", "link", "base", "noscript"]);
// Elements that draw nothing of their own: a client-rendered page ships one empty (`<div id="root">`).
const CONTAINER = new Set(["div", "span", "section", "main", "article", "header", "footer", "nav", "aside", "p"]);
const isWord = (c: string | undefined) => c !== undefined && /[\w-]/.test(c);
const isSpace = (c: string | undefined) => c !== undefined && /\s/.test(c);

/**
 * The response without comments and without the content of `<script>`, `<style>` and `<template>`.
 * Scanned once, front to back, rather than by regular expressions: those backtrack on a page full of unclosed `<!--`.
 */
export function visibleHtml(html: string) {
  const lower = html.toLowerCase();
  const out: string[] = [];
  // Where a search came up empty: nothing later can close what it looked for, so it isn't repeated for each opener.
  let noCommentEnd = false;
  let noTagEnd = false;
  const noCloser = new Set<string>();
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    out.push(html.slice(i, lt));
    i = lt + 1;
    if (html.startsWith("!--", i)) {
      const end = noCommentEnd ? -1 : html.indexOf("-->", i + 3);
      if (end < 0) noCommentEnd = true;
      else i = end + 3;
      if (end >= 0) continue;
    }
    const raw = RAW.find((name) => lower.startsWith(name, i) && !isWord(lower[i + name.length]));
    if (raw && !noCloser.has(raw)) {
      const tagEnd = noTagEnd ? -1 : html.indexOf(">", i);
      if (tagEnd < 0) noTagEnd = true;
      else {
        const end = closerEnd(lower, raw, tagEnd + 1);
        if (end >= 0) {
          i = end;
          continue;
        }
        noCloser.add(raw);
      }
    }
    out.push("<");
  }
  out.push(html.slice(i));
  return out.join("");
}

function closerEnd(lower: string, name: string, from: number) {
  for (let at = lower.indexOf(`</${name}`, from); at >= 0; at = lower.indexOf(`</${name}`, at + 1)) {
    let j = at + name.length + 2;
    while (isSpace(lower[j])) j++;
    if (lower[j] === ">") return j + 1;
  }
  return -1;
}

type Tag = { closing: boolean; name: string; attrs: Set<string>; end: number };

/** The tag that starts at `at` (a `<`), or undefined when it isn't one or never ends. */
function readTag(s: string, at: number): Tag | undefined {
  let i = at + 1;
  const closing = s[i] === "/";
  if (closing) i++;
  if (!/[a-zA-Z]/.test(s[i] ?? "")) return undefined;
  const start = i;
  while (isWord(s[i])) i++;
  const name = s.slice(start, i).toLowerCase();
  const attrs = new Set<string>();
  while (i < s.length && s[i] !== ">") {
    if (isSpace(s[i]) || s[i] === "/") {
      i++;
      continue;
    }
    const from = i;
    while (i < s.length && !isSpace(s[i]) && !"=>/".includes(s[i]!)) i++;
    if (i > from) attrs.add(s.slice(from, i).toLowerCase());
    else i++;
    while (isSpace(s[i])) i++;
    if (s[i] !== "=") continue;
    i++;
    while (isSpace(s[i])) i++;
    const quote = s[i] === '"' || s[i] === "'" ? s[i] : undefined;
    if (quote) {
      const close = s.indexOf(quote, i + 1);
      if (close < 0) return undefined;
      i = close + 1;
    } else while (i < s.length && !isSpace(s[i]) && s[i] !== ">") i++;
  }
  return i < s.length ? { closing, name, attrs, end: i + 1 } : undefined;
}

/** Whether the body has an element a browser would draw: not a script, and not inside a `hidden` one. */
export function hasRenderedElements(html: string) {
  const page = visibleHtml(html);
  const hiddenAt: number[] = [];
  const open: string[] = [];
  let inHead = false;
  let pos = 0;
  // No tag can end after the last `>`, so a tail of `<a <a <a` isn't scanned again from each `<`.
  const lastGt = page.lastIndexOf(">");
  while (pos < page.length) {
    const lt = page.indexOf("<", pos);
    const tag = lt < 0 || lt > lastGt ? undefined : readTag(page, lt);
    const text = page.slice(pos, lt < 0 ? page.length : lt);
    // What comes before a tag is shown only outside the head and the hidden elements.
    if (!inHead && hiddenAt.length === 0 && /\S/.test(text)) return true;
    if (lt < 0) return false;
    if (!tag) {
      // The doctype is no text; any other `<` that starts no tag (`a < b`) is.
      const doctype = /^<!doctype/i.test(page.slice(lt, lt + 9));
      const end = doctype ? page.indexOf(">", lt) : -1;
      pos = end >= 0 ? end + 1 : lt + 1;
      if (!doctype && !inHead && hiddenAt.length === 0) return true;
      continue;
    }
    pos = tag.end;
    const { name } = tag;
    if (tag.closing) {
      if (name === "head") inHead = false;
      const i = open.lastIndexOf(name);
      if (i >= 0) {
        open.length = i;
        while (hiddenAt.length && hiddenAt[hiddenAt.length - 1]! >= i) hiddenAt.pop();
      }
      continue;
    }
    if (name === "head") inHead = true;
    else if (name === "body") inHead = false;
    if (inHead || NOT_CONTENT.has(name)) continue;
    const hidden = tag.attrs.has("hidden");
    if (hiddenAt.length === 0 && !hidden && !CONTAINER.has(name)) return true;
    if (!VOID.has(name) && !page.slice(lt, tag.end).endsWith("/>")) {
      open.push(name);
      if (hidden) hiddenAt.push(open.length - 1);
    }
  }
  return false;
}
