import { expect, test } from "vitest";
import { verifyResponse } from "../../src/scenario-yaml/verify.js";
import { hasRenderedElements, visibleHtml } from "../../src/protocols/html.js";
import type { HttpResponse } from "../../src/protocols/http.js";

// What Next.js 16 sends for a page whose client provider renders nothing before it mounts.
const rscOnly = `<!DOCTYPE html><html><head><style>.a{content:"hello"}</style><script>window.x="hello"</script></head><body><div hidden=""><!--$--><!--/$--></div><script>self.__next_f.push([1,"{\\"initialItems\\":[{\\"title\\":\\"hello\\"}]}"])</script></body></html>`;

const response = (text: string): HttpResponse => ({ method: "GET", url: "http://app/", status: 200, headers: new Headers({ "content-type": "text/html" }), text, json: undefined, durationMs: 1 });

test("visibleHtml drops scripts, styles, templates and comments, and keeps the markup and text between them", () => {
  expect(visibleHtml(rscOnly)).toBe(`<!DOCTYPE html><html><head></head><body><div hidden=""></div></body></html>`);
  expect(visibleHtml("<p>a</p><SCRIPT type='x'>1 < 2</SCRIPT><template><b>t</b></template><!-- c --><p>b</p>")).toBe("<p>a</p><p>b</p>");
});

test("hasRenderedElements is false when the body holds only scripts, comments and hidden elements", () => {
  expect(hasRenderedElements(rscOnly)).toBe(false);
  expect(hasRenderedElements("<html><body><script>1</script></body></html>")).toBe(false);
  expect(hasRenderedElements("<html><body><main><h1>Items</h1></main><script>1</script></body></html>")).toBe(true);
  expect(hasRenderedElements("<p>a fragment</p>")).toBe(true);
});

test("a comment opener inside a script doesn't swallow the markup after it, and a script inside a comment is gone with it", () => {
  expect(visibleHtml(`<script>var a="<!--";</script><p>real</p><!-- c -->`)).toBe("<p>real</p>");
  expect(visibleHtml("<!-- <script> --><p>x</p><script>1</script>")).toBe("<p>x</p>");
});

test("hasRenderedElements sees what follows a closed hidden element, and takes an empty container for no content", () => {
  expect(hasRenderedElements(`<body><div hidden><span>x</span></div><form action="/a"></form></body>`)).toBe(true);
  expect(hasRenderedElements("<div hidden></div><p>hi</p>")).toBe(true);
  expect(hasRenderedElements(`<!DOCTYPE html><html><body><div id="root"></div><script src="/app.js"></script></body></html>`)).toBe(false);
  expect(hasRenderedElements(`<body><div id="root"><div hidden>x</div></div></body>`)).toBe(false);
  expect(hasRenderedElements(`<body><div id="root">Loading</div></body>`)).toBe(true);
  expect(hasRenderedElements(`<body><div id="root"><img src="a.png"></div></body>`)).toBe(true);
});

test("a page of unclosed comments, scripts and tags is read in linear time", () => {
  const started = performance.now();
  for (const piece of ["<!--", "<script>", "<a x='", "<a ", '<a x="" ', "<template>", "</script "]) {
    const page = `<div hidden>${piece.repeat(60_000)}`;
    visibleHtml(page);
    hasRenderedElements(page);
  }
  expect(performance.now() - started).toBeLessThan(3000);
});

test("expect.html matches the page without its scripts, so text that only the RSC payload holds does not pass", () => {
  expect(() => verifyResponse(response(rscOnly), { text: { $contains: "hello" } }, {})).not.toThrow();
  expect(() => verifyResponse(response(rscOnly), { html: { $contains: "hello" } }, {})).toThrow("response html");
  expect(() => verifyResponse(response("<body><ul><li>hello</li></ul><script>x</script></body>"), { html: { $contains: "<li>hello</li>" } }, {})).not.toThrow();
});
