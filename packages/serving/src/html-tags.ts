export type HtmlTag = {
  kind: "start" | "end";
  name: string;
  start: number;
  end: number;
  attributes: Map<string, string>;
};

export type HtmlToken = HtmlTag | { kind: "malformed" };

const RAW_TEXT = new Set(["script", "style", "title", "textarea", "xmp", "iframe", "noembed"]);
const SPACE = /[\t\n\f\r ]/;

function isAsciiLetter(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z]/.test(char);
}

function skipSpace(text: string, from: number): number {
  let at = from;
  while (at < text.length && SPACE.test(text[at] ?? "")) at += 1;
  return at;
}

function readUntil(text: string, from: number, stop: RegExp): number {
  let at = from;
  while (at < text.length && !stop.test(text[at] ?? "")) at += 1;
  return at;
}

function readTag(text: string, lower: string, lt: number): HtmlTag | null {
  const closing = text[lt + 1] === "/";
  const nameStart = lt + (closing ? 2 : 1);
  const nameEnd = readUntil(text, nameStart, /[\t\n\f\r />]/);
  const attributes = new Map<string, string>();
  let at = nameEnd;
  for (;;) {
    while (at < text.length && (SPACE.test(text[at] ?? "") || text[at] === "/")) at += 1;
    if (at >= text.length) return null;
    if (text[at] === ">") break;
    const attrStart = at;
    at = readUntil(text, text[at] === "=" ? at + 1 : at, /[\t\n\f\r />=]/);
    const name = lower.slice(attrStart, at);
    let value = "";
    at = skipSpace(text, at);
    if (text[at] === "=") {
      at = skipSpace(text, at + 1);
      const quote = text[at];
      if (quote === '"' || quote === "'") {
        const close = text.indexOf(quote, at + 1);
        if (close === -1) return null;
        value = text.slice(at + 1, close);
        at = close + 1;
      } else {
        const valueStart = at;
        at = readUntil(text, at, /[\t\n\f\r >]/);
        value = text.slice(valueStart, at);
      }
    }
    if (!attributes.has(name)) attributes.set(name, value);
  }
  return {
    kind: closing ? "end" : "start",
    name: lower.slice(nameStart, nameEnd),
    start: lt,
    end: at + 1,
    attributes,
  };
}

function rawTextEnd(lower: string, name: string, from: number): number {
  let at = from;
  for (;;) {
    const close = lower.indexOf(`</${name}`, at);
    if (close === -1) return -1;
    const after = lower[close + name.length + 2];
    if (after === undefined || /[\t\n\f\r />]/.test(after)) return close;
    at = close + 1;
  }
}

function commentEnd(text: string, lt: number): number {
  if (text.startsWith(">", lt + 4)) return lt + 5;
  if (text.startsWith("->", lt + 4)) return lt + 6;
  const close = text.indexOf("-->", lt + 4);
  if (close === -1 || text.slice(lt + 4, close).includes("--!")) return -1;
  return close + 3;
}

export function* htmlTokens(text: string): Generator<HtmlToken> {
  const lower = text.toLowerCase();
  let at = 0;
  for (;;) {
    const lt = text.indexOf("<", at);
    if (lt === -1) return;
    const next = text[lt + 1];

    if (text.startsWith("<!--", lt)) {
      const end = commentEnd(text, lt);
      if (end === -1) {
        yield { kind: "malformed" };
        return;
      }
      at = end;
      continue;
    }

    const isTag = isAsciiLetter(next) || (next === "/" && isAsciiLetter(text[lt + 2]));
    if (!isTag) {
      if (next === "!" || next === "?" || next === "/") {
        const close = text.indexOf(">", lt);
        const quoted = next === "!" && /["']/.test(text.slice(lt, close));
        if (close === -1 || quoted) {
          yield { kind: "malformed" };
          return;
        }
        at = close + 1;
      } else {
        at = lt + 1;
      }
      continue;
    }

    const tag = readTag(text, lower, lt);
    if (!tag) {
      yield { kind: "malformed" };
      return;
    }
    yield tag;
    at = tag.end;

    if (tag.kind === "start" && RAW_TEXT.has(tag.name)) {
      const close = rawTextEnd(lower, tag.name, at);
      const escapedScript = tag.name === "script" && lower.slice(at, close).includes("<!--");
      if (close === -1 || escapedScript) {
        yield { kind: "malformed" };
        return;
      }
      at = close;
    }
  }
}
