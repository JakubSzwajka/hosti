import { describe, expect, it } from "vitest";
import { parseByteRange } from "../index";

describe("single HTTP byte ranges", () => {
  it.each([
    ["bytes=0-0", 100, 0, 0],
    ["bytes=10-19", 100, 10, 19],
    ["bytes=90-", 100, 90, 99],
    ["bytes=-10", 100, 90, 99],
    ["bytes=90-200", 100, 90, 99],
    ["bytes=-200", 100, 0, 99],
    ["bytes=0001-0002", 100, 1, 2],
    ["BYTES=0-1", 100, 0, 1],
    ["bytes=0-999999999999999999999999999999", 100, 0, 99],
    ["bytes=-999999999999999999999999999999", 100, 0, 99],
    ["bytes=0-", 1, 0, 0],
  ])("resolves %s against %i bytes", (header, size, start, end) => {
    expect(parseByteRange(header, size)).toEqual({ kind: "range", start, end });
  });

  it.each([
    [null, 100],
    ["", 100],
    ["bytes=-", 100],
    ["bytes=10-1", 100],
    ["bytes=0-1,5-6", 100],
    ["bytes=0-1,", 100],
    ["items=0-1", 100],
    ["bytes=0.5-1", 100],
    ["bytes=+0-1", 100],
    ["bytes=0--1", 100],
    ["bytes=0 - 1", 100],
    ["bytes=1e2-", 100],
    ["bytes=NaN-", 100],
    ["bytes=Infinity-", 100],
    ["bytes=0-1junk", 100],
    ["bytes=1-0", 0],
  ])("ignores malformed or unsupported %s", (header, size) => {
    expect(parseByteRange(header, size)).toEqual({ kind: "ignore" });
  });

  it.each([
    ["bytes=100-", 100],
    ["bytes=100-200", 100],
    ["bytes=-0", 100],
    ["bytes=999999999999999999999999999999-", 100],
    ["bytes=0-", 0],
    ["bytes=0-1", 0],
    ["bytes=-1", 0],
    ["bytes=-0", 0],
  ])("rejects unsatisfiable %s against %i bytes", (header, size) => {
    expect(parseByteRange(header, size)).toEqual({ kind: "unsatisfiable" });
  });
});
