import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { buildPagePolicy, injectScriptHashes, inlineScriptHashes } from "./csp";

const expectedHash = (body: string) => `'sha256-${createHash("sha256").update(body).digest("base64")}'`;

describe("inlineScriptHashes", () => {
  test("ignores HTML comments, unterminated comments, and prefix tags like <scripted>", () => {
    const body = "console.log(1);";
    const html = [
      '<!-- <script>alert("commented")</script> -->',
      "<scripted>not a script</scripted>",
      `<script type="module">${body}</script>`,
      "<!-- <script>unterminated",
    ].join("\n");
    expect(inlineScriptHashes(html)).toEqual([expectedHash(body)]);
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
    expect(inlineScriptHashes(html)).toEqual([expectedHash(a), expectedHash(b)]);
  });

  test("preserves indices across length-changing Unicode characters such as İ", () => {
    const body = "window.ok = true;";
    const html = `<p>İstanbul İİİ</p><script>${body}</script>`;
    expect(inlineScriptHashes(html)).toEqual([expectedHash(body)]);
  });

  test("handles > inside quoted attributes and distinguishes src from data-src or attribute values", () => {
    const body = "window.x = 1;";
    const html = [
      '<script type="module" src="/@vite/client"></script>',
      `<script type="module" data-expr="a>b" data-src="ignored" data-x=" src=1">${body}</script>`,
    ].join("\n");
    expect(inlineScriptHashes(html)).toEqual([expectedHash(body)]);
  });
});

describe("buildPagePolicy", () => {
  test("matches app/index.html baseline verbatim when no inline scripts or frameAncestors are given", async () => {
    const raw = await Bun.file(`${import.meta.dir}/../app/index.html`).text();
    const appPolicy = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(raw)?.[1] ?? "";
    expect(appPolicy.length).toBeGreaterThan(0);
    expect(buildPagePolicy("")).toBe(appPolicy);
    expect(buildPagePolicy("", { frameAncestors: "'self'" })).toBe(`${appPolicy}; frame-ancestors 'self'`);
  });

  test("applies replaceTokens before hashing inline scripts", () => {
    const template = "<script>window.__BASE__ = '%%TRUEFORGE_BASE_PATH%%';</script>";
    const policy = buildPagePolicy(template, { replaceTokens: { "%%TRUEFORGE_BASE_PATH%%": "/" } });
    const renderedBody = "window.__BASE__ = '/';";
    expect(policy).toContain(`script-src 'self' ${expectedHash(renderedBody)};`);
    expect(policy).not.toContain(expectedHash("window.__BASE__ = '%%TRUEFORGE_BASE_PATH%%';"));
  });

  test("deduplicates scripts, skips empty bodies, and hashes attributed and uppercase inline scripts", () => {
    const a = "window.a = 1;";
    const b = "window.b = 2;";
    const html = [
      `<SCRIPT>${a}</SCRIPT>`,
      `<script type="module">${b}</script>`,
      `<script>${a}</script>`,
      "<script></script>",
      '<script type="module" src="/app.js"></script>',
    ].join("\n");
    const policy = buildPagePolicy(html, { frameAncestors: "'self'" });
    expect(policy).toContain(`script-src 'self' ${expectedHash(a)} ${expectedHash(b)};`);
    expect(policy.match(/'sha256-/g)).toHaveLength(2);
    expect(policy).toEndWith("; frame-ancestors 'self'");
  });

  test("omits frame-ancestors when option is unset or blank", () => {
    expect(buildPagePolicy("")).not.toContain("frame-ancestors");
    expect(buildPagePolicy("", { frameAncestors: "   " })).not.toContain("frame-ancestors");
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
    expect(out).toContain(`script-src "self" ${expectedHash(body)}; object-src "none"`);
  });

  test("fails closed when inline scripts exist without a matching CSP meta tag", () => {
    expect(() => injectScriptHashes("<script>alert(1)</script>")).toThrow(/forge-lab:csp-hashes/);
    const noScriptSrc =
      '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'" /><script>alert(1)</script>';
    expect(() => injectScriptHashes(noScriptSrc)).toThrow(/forge-lab:csp-hashes/);
  });
});
