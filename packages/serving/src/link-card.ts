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

const HEAD_OPEN = /<head(?:\s[^>]*)?>/i;
const TITLE = /<title(?:\s[^>]*)?>([\s\S]*?)<\/title\s*>/i;
const OWN_CARD = /<meta\b[^>]*og:(?:title|image)/i;

function byteString(bytes: Uint8Array): string {
  // One char per byte, so a regex index over this string is a byte offset into the file.
  let out = "";
  for (let start = 0; start < bytes.length; start += 0x8000) {
    out += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  }
  return out;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name.startsWith("#")) {
      const code =
        name[1] === "x" || name[1] === "X"
          ? Number.parseInt(name.slice(2), 16)
          : Number.parseInt(name.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
  });
}

function documentTitle(bytes: Uint8Array, text: string): string {
  const headEnd = text.search(/<\/head\s*>/i);
  const match = TITLE.exec(headEnd === -1 ? text : text.slice(0, headEnd));
  if (!match?.[1]) return "";
  const start = match.index + match[0].indexOf(">") + 1;
  const raw = new TextDecoder().decode(bytes.subarray(start, start + match[1].length));
  const title = decodeEntities(raw).replace(/\s+/g, " ").trim();
  const chars = [...title];
  return chars.length > TITLE_MAX_CHARS
    ? `${chars.slice(0, TITLE_MAX_CHARS - 1).join("")}…`
    : title;
}

export function withDefaultLinkCard(html: Uint8Array, input: DefaultCardInput): Uint8Array | null {
  const text = byteString(html);
  if (OWN_CARD.test(text)) return null;
  const head = HEAD_OPEN.exec(text);
  if (!head) return null;

  const tags = cardTags({
    title: documentTitle(html, text) || input.fallbackTitle,
    description: SHARED_DESCRIPTION,
    image: `${input.baseUrl}${LINK_CARD_IMAGES.shared}`,
    imageAlt: "Hosti",
  });
  const inserted = new TextEncoder().encode(`\n${tags.join("\n")}\n`);
  const cut = head.index + head[0].length;
  const out = new Uint8Array(html.length + inserted.length);
  out.set(html.subarray(0, cut), 0);
  out.set(inserted, cut);
  out.set(html.subarray(cut), cut + inserted.length);
  return out;
}
