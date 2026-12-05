import { describe, expect, it } from "vitest";
import { withDefaultLinkCard } from "../index";

const INPUT = { baseUrl: "https://hosti.example.test", fallbackTitle: "fallback" };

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
});
