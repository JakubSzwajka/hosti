import { decodeNamedCharacterReference } from "decode-named-character-reference";
import { type HtmlTag, htmlTokens } from "./html-tags";

export const LINK_CARD_IMAGES = {
  shared: "/og/hosti-card.png",
  private: "/og/hosti-private.png",
} as const;

export const LINK_CARD_IMAGE_SIZE = { width: 1200, height: 630 } as const;

const SHARED_DESCRIPTION = "Statyczna strona udostępniona linkiem na Hosti.";
const PRIVATE_TITLE = "Prywatna strona na Hosti";
const PRIVATE_DESCRIPTION = "Ta strona jest prywatna. Otwórz link i podaj PIN, aby ją zobaczyć.";
const UNAVAILABLE_TITLE = "Strona niedostępna";
const UNAVAILABLE_DESCRIPTION = "Ta strona na Hosti jest prywatna albo już nie istnieje.";
const TITLE_MAX_CHARS = 200;

type Card = {
  title: string;
  description: string;
  image: string;
  imageAlt: string;
  url?: string;
};

function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function cardTags(card: Card): string[] {
  const title = escapeHtmlAttribute(card.title);
  const description = escapeHtmlAttribute(card.description);
  const image = escapeHtmlAttribute(card.image);
  return [
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="Hosti" />`,
    `<meta property="og:title" content="${title}" />`,
    `<meta property="og:description" content="${description}" />`,
    ...(card.url ? [`<meta property="og:url" content="${escapeHtmlAttribute(card.url)}" />`] : []),
    `<meta property="og:image" content="${image}" />`,
    `<meta property="og:image:width" content="${LINK_CARD_IMAGE_SIZE.width}" />`,
    `<meta property="og:image:height" content="${LINK_CARD_IMAGE_SIZE.height}" />`,
    `<meta property="og:image:alt" content="${escapeHtmlAttribute(card.imageAlt)}" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${title}" />`,
    `<meta name="twitter:description" content="${description}" />`,
    `<meta name="twitter:image" content="${image}" />`,
  ];
}

export function privateCardTags(baseUrl: string, url?: string): string[] {
  return cardTags({
    title: PRIVATE_TITLE,
    description: PRIVATE_DESCRIPTION,
    image: `${baseUrl}${LINK_CARD_IMAGES.private}`,
    imageAlt: PRIVATE_TITLE,
    ...(url ? { url } : {}),
  });
}

export function unavailableCardTags(baseUrl: string): string[] {
  return cardTags({
    title: UNAVAILABLE_TITLE,
    description: UNAVAILABLE_DESCRIPTION,
    image: `${baseUrl}${LINK_CARD_IMAGES.private}`,
    imageAlt: UNAVAILABLE_TITLE,
  });
}

export type DefaultCardInput = { baseUrl: string; fallbackTitle: string };

const OWN_CARD_PROPERTIES = new Set([
  "og:title",
  "og:image",
  "og:image:url",
  "og:image:secure_url",
]);

function byteString(bytes: Uint8Array): string {
  // One char per byte, so an index into this string is a byte offset into the file.
  let out = "";
  for (let start = 0; start < bytes.length; start += 0x8000) {
    out += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  }
  return out;
}

const WINDOWS_1252_C1 =
  "\u20ac\u0081\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u008d\u017d\u008f" +
  "\u0090\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u009d\u017e\u0178";

function numericReference(code: number): string {
  if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "\ufffd";
  if (code >= 0x80 && code <= 0x9f) return WINDOWS_1252_C1[code - 0x80] ?? "\ufffd";
  return String.fromCodePoint(code);
}

function decodeCharacterReferences(text: string): string {
  return text.replace(
    /&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([A-Za-z][A-Za-z0-9]*));/g,
    (whole, decimal?: string, hex?: string, name?: string) => {
      if (decimal !== undefined) return numericReference(Number.parseInt(decimal, 10));
      if (hex !== undefined) return numericReference(Number.parseInt(hex, 16));
      return (name !== undefined && decodeNamedCharacterReference(name)) || whole;
    },
  );
}

function mayBeOwnCard(tag: HtmlTag): boolean {
  if (tag.kind !== "start" || tag.name !== "meta") return false;
  return ["property", "name"].some((key) => {
    const value = (tag.attributes.get(key) ?? "").trim().toLowerCase();
    return value.includes("&") || OWN_CARD_PROPERTIES.has(value);
  });
}

type CardSlot = { headEnd: number; title: { start: number; end: number } | null };

function findCardSlot(text: string): CardSlot | null {
  let headEnd = -1;
  let inHead = true;
  let titleStart = -1;
  let title: CardSlot["title"] = null;
  for (const token of htmlTokens(text)) {
    if (token.kind === "malformed" || mayBeOwnCard(token)) return null;
    if (token.kind === "start" && token.name === "head" && headEnd === -1) headEnd = token.end;
    if (token.kind === "start" && token.name === "title" && inHead && titleStart === -1) {
      titleStart = token.end;
    }
    if (token.kind === "end" && token.name === "title" && titleStart !== -1 && !title) {
      title = { start: titleStart, end: token.start };
    }
    if ((token.kind === "end" && token.name === "head") || token.name === "body") inHead = false;
  }
  return headEnd === -1 ? null : { headEnd, title };
}

function documentTitle(bytes: Uint8Array, slot: CardSlot): string {
  if (!slot.title) return "";
  const raw = new TextDecoder().decode(bytes.subarray(slot.title.start, slot.title.end));
  const title = decodeCharacterReferences(raw).replace(/\s+/g, " ").trim();
  const chars = [...title];
  return chars.length > TITLE_MAX_CHARS
    ? `${chars.slice(0, TITLE_MAX_CHARS - 1).join("")}…`
    : title;
}

export function withDefaultLinkCard(html: Uint8Array, input: DefaultCardInput): Uint8Array | null {
  const slot = findCardSlot(byteString(html));
  if (!slot) return null;

  const tags = cardTags({
    title: documentTitle(html, slot) || input.fallbackTitle,
    description: SHARED_DESCRIPTION,
    image: `${input.baseUrl}${LINK_CARD_IMAGES.shared}`,
    imageAlt: "Hosti",
  });
  const inserted = new TextEncoder().encode(`\n${tags.join("\n")}\n`);
  const cut = slot.headEnd;
  const out = new Uint8Array(html.length + inserted.length);
  out.set(html.subarray(0, cut), 0);
  out.set(inserted, cut);
  out.set(html.subarray(cut), cut + inserted.length);
  return out;
}
