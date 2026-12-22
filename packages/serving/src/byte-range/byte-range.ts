export type ByteRange =
  | { kind: "ignore" }
  | { kind: "unsatisfiable" }
  | { kind: "range"; start: number; end: number };

export function parseByteRange(header: string | null, size: number): ByteRange {
  const match = header?.match(/^bytes=(\d*)-(\d*)$/i);
  const first = match?.[1] ?? "";
  const last = match?.[2] ?? "";
  if (!match || (!first && !last)) return { kind: "ignore" };

  const length = BigInt(size);
  if (!first) {
    const suffix = BigInt(last);
    if (suffix === 0n || length === 0n) return { kind: "unsatisfiable" };
    return {
      kind: "range",
      start: Number(suffix >= length ? 0n : length - suffix),
      end: size - 1,
    };
  }

  const start = BigInt(first);
  const end = last ? BigInt(last) : length - 1n;
  if (last && end < start) return { kind: "ignore" };
  if (start >= length) return { kind: "unsatisfiable" };
  return {
    kind: "range",
    start: Number(start),
    end: Number(end >= length ? length - 1n : end),
  };
}
