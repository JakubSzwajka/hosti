import { describe, expect, it } from "vitest";
import { withDefaultLinkCard } from "../index";

const INPUT = { baseUrl: "https://hosti.example.test", fallbackTitle: "fallback" };

function carded(html: string): string | null {
  const out = withDefaultLinkCard(Buffer.from(html), INPUT);
  return out ? new TextDecoder().decode(out) : null;
}

function cardTitle(html: string): string | undefined {
  return carded(html)?.match(/<meta property="og:title" content="([^"]*)" \/>/)?.[1];
}

describe("withDefaultLinkCard", () => {
  it("keeps every original byte of a document that is not UTF-8", () => {
    const head = Buffer.from("<html><head>", "latin1");
    const rest = Buffer.from(
      "<title>Caf\xe9 \x93menu\x94</title></head><body>\xff\xfe</body></html>",
      "latin1",
    );
    const out = withDefaultLinkCard(Buffer.concat([head, rest]), INPUT);
    expect(out).not.toBeNull();
    const bytes = Buffer.from(out ?? []);
    expect(bytes.subarray(0, head.length)).toEqual(head);
    expect(bytes.subarray(bytes.length - rest.length)).toEqual(rest);
  });

  it("reads the title from the head, not from an SVG title in the body", () => {
    const html = "<html><head></head><body><svg><title>Chart</title></svg></body></html>";
    const out = new TextDecoder().decode(
      withDefaultLinkCard(Buffer.from(html), INPUT) ?? undefined,
    );
    expect(out).toContain('<meta property="og:title" content="fallback" />');
  });

  it("inserts after a head tag whose quoted attribute holds a >", () => {
    const head = `<html><head data-note="a>b" lang='x>y'>`;
    const out = carded(`${head}<title>T</title></head></html>`);
    expect(out?.startsWith(`${head}\n<meta property="og:type"`)).toBe(true);
  });

  it("skips a commented-out head and inserts after the real one", () => {
    const html = "<!-- <head> --><html><head><title>T</title></head></html>";
    expect(carded(html)?.startsWith("<!-- <head> --><html><head>\n<meta ")).toBe(true);
    expect(carded("<!-- <head> --><p>no real head</p>")).toBeNull();
  });

  it.each([
    ["content before property, with > in it", '<meta content="A > B" property="og:title">'],
    ["upper-case name", "<META NAME='OG:TITLE' CONTENT='Own'>"],
    ["og:image:secure_url", '<meta property="og:image:secure_url" content="https://x.test/a.png">'],
    ["og:image:url", '<meta property="og:image:url" content="https://x.test/a.png">'],
  ])("leaves a document with its own card alone: %s", (_case, meta) => {
    expect(carded(`<html><head>${meta}<title>T</title></head></html>`)).toBeNull();
  });

  it.each([
    ["og:image:width alone", '<meta property="og:image:width" content="1200">'],
    ["a commented-out og:title", '<!-- <meta property="og:title" content="Old"> -->'],
    ["og:title inside a script", "<script>const t = '<meta property=\"og:title\">';</script>"],
  ])("still adds the card next to %s", (_case, markup) => {
    expect(cardTitle(`<html><head>${markup}<title>T</title></head></html>`)).toBe("T");
  });

  it("does not add a card when a quote or comment never closes", () => {
    expect(carded('<html><head><meta name="x></head><body></body></html>')).toBeNull();
    expect(carded("<html><head><!-- open <title>T</title></head></html>")).toBeNull();
  });

  it("decodes named and numeric character references in the title, then escapes it", () => {
    const html =
      "<html><head><title>Caf&eacute; &copy; &frac12; &#x1F600; &#8212; &#150; &bogus;</title></head></html>";
    expect(cardTitle(html)).toBe("Café © ½ 😀 — – &amp;bogus;");
  });

  it.each([
    [
      "a declaration with a quote",
      '<!DOCTYPE html SYSTEM "a>b"><html><head><title>T</title></head></html>',
    ],
    [
      "an & in a meta property",
      '<html><head><meta property="og&#58;title" content="Own"><title>T</title></head></html>',
    ],
    [
      "an & in a meta name",
      "<html><head><meta name='og:title&amp;' content='Own'><title>T</title></head></html>",
    ],
    ["a comment with --!>", "<html><!-- a --!> <head> --><head><title>T</title></head></html>"],
    [
      "a script holding <!--",
      "<html><head><script><!-- x = 1;</script><title>T</title></head></html>",
    ],
  ])("serves a document with %s byte-identical", (_case, html) => {
    const bytes = Buffer.from(html);
    expect(Buffer.from(withDefaultLinkCard(bytes, INPUT) ?? bytes)).toEqual(bytes);
  });
});
