import { describe, expect, test } from "bun:test";
import { injectScriptHashes, inlineScriptHashes, scriptElements, sha256Hash } from "./csp";

describe("scriptElements and inlineScriptHashes", () => {
  test("ignores HTML comments, unterminated comments, and prefix tags like <scripted>", () => {
    const body = "console.log(1);";
    const html = [
      '<!-- <script>alert("commented")</script> -->',
      "<scripted>not a script</scripted>",
      `<script type="module">${body}</script>`,
      "<!-- <script>unterminated",
    ].join("\n");
    expect(inlineScriptHashes(html)).toEqual([sha256Hash(body)]);
  });

  test("handles uppercase tags, multiple inline scripts, deduplication, and empty bodies", () => {
    const a = "window.a = 1;";
    const b = "window.b = 2;";
    const html = [
      `<SCRIPT>${a}</SCRIPT>`,
      `<script type="module">${b}</script>`,
      `<script>${a}</script>`,
      "<script></script>",
    ].join("\n");
    expect(inlineScriptHashes(html)).toEqual([sha256Hash(a), sha256Hash(b)]);
  });

  test("preserves indices across length-changing Unicode characters such as İ", () => {
    const body = "window.ok = true;";
    const html = `<p>İstanbul İİİ</p><script>${body}</script>`;
    expect(scriptElements(html)).toEqual([{ openTag: "<script>", body }]);
    expect(inlineScriptHashes(html)).toEqual([sha256Hash(body)]);
  });

  test("handles > inside quoted attributes and distinguishes src from data-src or attribute values", () => {
    const body = "window.x = 1;";
    const html = [
      '<script type="module" src="/@vite/client"></script>',
      `<script type="module" data-expr="a>b" data-src="ignored" data-x=" src=1">${body}</script>`,
    ].join("\n");
    expect(inlineScriptHashes(html)).toEqual([sha256Hash(body)]);
  });
});

describe("injectScriptHashes", () => {
  test("leaves HTML unchanged when there are no inline scripts", () => {
    const html =
      "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'; script-src 'self'\" />" +
      '<script type="module" src="/src/main.tsx"></script>';
    expect(injectScriptHashes(html)).toBe(html);
  });

  test("leaves raw app/index.html unchanged (production build baseline)", async () => {
    const raw = await Bun.file(`${import.meta.dir}/../app/index.html`).text();
    expect(injectScriptHashes(raw)).toBe(raw);
  });

  test("handles single-quoted content, tight semicolons, and comments before the meta tag", () => {
    const body = "console.log(1);";
    const html = [
      '<!-- <meta http-equiv="Content-Security-Policy" content="script-src \'self\'" /> -->',
      `<META HTTP-EQUIV='Content-Security-Policy' CONTENT='default-src "self";script-src "self";object-src "none"' />`,
      `<script type="module">${body}</script>`,
    ].join("\n");
    const out = injectScriptHashes(html);
    expect(out).toContain(`script-src "self" ${sha256Hash(body)}; object-src "none"`);
  });

  test("fails closed when inline scripts exist without a matching CSP meta tag", () => {
    expect(() => injectScriptHashes("<script>alert(1)</script>")).toThrow(/forge-lab:csp-hashes/);
    const noScriptSrc =
      '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'" /><script>alert(1)</script>';
    expect(() => injectScriptHashes(noScriptSrc)).toThrow(/forge-lab:csp-hashes/);
  });
});
