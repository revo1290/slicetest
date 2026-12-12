/** Reading an HTML response the way a person sees it: without the scripts a framework ships next to the markup. */

// One pass, as the leftmost wins: a `<!--` inside a script starts no comment, and a script inside a comment isn't one.
// Not rendered: a framework's payload (`self.__next_f.push(...)`) and styles hold text the page never shows.
const NOT_SHOWN = /<!--[\s\S]*?-->|<(script|style|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
// Elements that draw nothing of their own: a client-rendered page ships one empty (`<div id="root">`).
const CONTAINER = new Set(["div", "span", "section", "main", "article", "header", "footer", "nav", "aside", "p"]);
const TAG = /<(\/?)([a-zA-Z][\w-]*)((?:\s+[^\s=>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*\/?>/g;
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const NOT_CONTENT = new Set(["html", "head", "body", "title", "meta", "link", "base", "noscript"]);

/** The response without comments and without the content of `<script>`, `<style>` and `<template>`. */
export function visibleHtml(html: string) {
  return html.replace(NOT_SHOWN, "");
}

/** Whether the body has an element a browser would draw: not a script, and not inside a `hidden` one. */
export function hasRenderedElements(html: string) {
  const hiddenAt: number[] = [];
  const open: string[] = [];
  const page = visibleHtml(html).replace(/<!doctype[^>]*>/i, "");
  const head = /<head\b[^>]*>[\s\S]*?<\/head\s*>/i.exec(page);
  const body = head ? page.slice(0, head.index) + page.slice(head.index + head[0].length) : page;
  let end = 0;
  for (const m of body.matchAll(TAG)) {
    if (hiddenAt.length === 0 && /\S/.test(body.slice(end, m.index))) return true;
    end = m.index + m[0].length;
    const name = m[2]!.toLowerCase();
    if (m[1]) {
      const i = open.lastIndexOf(name);
      if (i >= 0) {
        open.length = i;
        while (hiddenAt.length && hiddenAt[hiddenAt.length - 1]! >= i) hiddenAt.pop();
      }
      continue;
    }
    if (NOT_CONTENT.has(name)) continue;
    if (hiddenAt.length === 0 && !CONTAINER.has(name) && !/(^|\s)hidden(\s|=|$)/i.test(m[3] ?? "")) return true;
    if (!VOID.has(name) && !m[0].endsWith("/>")) {
      open.push(name);
      if (/(^|\s)hidden(\s|=|$)/i.test(m[3] ?? "")) hiddenAt.push(open.length - 1);
    }
  }
  return hiddenAt.length === 0 && /\S/.test(body.slice(end));
}
