// @vitest-environment jsdom
// Sanity checks for the committed client/vendor/viewer-frame-html.js bundle: the HTML
// fragment the native viewport hands to <HtmlFrame> must parse as intended and keep
// its inline script intact (no unescaped "</script" may end the element early).
import { describe, expect, it } from "vitest";
import { viewerFrameHtml } from "../client/vendor/viewer-frame-html";

const SCRIPT_OPEN = "<script>";

function scriptBody(): string {
  const start = viewerFrameHtml.indexOf(SCRIPT_OPEN);
  const end = viewerFrameHtml.lastIndexOf("</script>");
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return viewerFrameHtml.slice(start + SCRIPT_OPEN.length, end);
}

describe("viewer-frame-html fragment", () => {
  it("carries the viewer CSS, the root div and exactly one inline script", () => {
    expect(viewerFrameHtml.startsWith("<style>html,body,#root{")).toBe(true);
    expect(viewerFrameHtml).toContain("touch-action:none");
    expect(viewerFrameHtml).toContain("-webkit-touch-callout:none;");
    expect(viewerFrameHtml).toContain("<div id=\"root\"></div>");
    expect(viewerFrameHtml.match(/<script>/g)).toHaveLength(1);
    expect(viewerFrameHtml.match(/<\/script/gi)).toHaveLength(1);
    expect(viewerFrameHtml.endsWith("</script>")).toBe(true);
  });

  it("contains no unescaped </script inside the inline script", () => {
    // The only "</script" in the whole fragment is the final closing tag; the body
    // between the tags must be free of it (escaped "<\/script" sequences are fine).
    expect(scriptBody()).not.toMatch(/<\/script/i);
  });

  it("parses as one script element whose text survives the HTML parser", () => {
    document.body.innerHTML = viewerFrameHtml;
    const scripts = document.body.querySelectorAll("script");
    expect(scripts).toHaveLength(1);
    expect(scripts[0].textContent).toContain("ready");
    expect(document.body.querySelectorAll("#root")).toHaveLength(1);
    expect(document.body.querySelectorAll("style")).toHaveLength(1);
  });

  it("keeps the inline script valid JavaScript", () => {
    // Compiling (not running) catches any syntax the escaping may have broken.
    expect(() => new Function(scriptBody())).not.toThrow();
  });
});
