// Sub-chunk slicing for the native HtmlFrame transfer (shared/stream.ts), and the
// guarantee it rests on: the daemon's CHUNK_BYTES is an exact multiple of 3, so only
// the final daemon chunk carries base64 padding, and every 524288-character slice
// (a multiple of 4) decodes to whole bytes.
import { describe, expect, it } from "vitest";
import { decodeBase64 } from "../shared/base64";
import { CHUNK_BYTES } from "../shared/limits";
import { sliceBase64, SUB_CHUNK_CHARS } from "../shared/stream";

const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const randomBytes = (length: number) => {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index++) bytes[index] = (index * 7 + (index >> 3) * 13) & 0xff;
  return bytes;
};
/** Decodes every sub-chunk of `data` back into one byte string. */
const decodeSlices = (data: string): Uint8Array => {
  const parts = sliceBase64(data).map((slice) => decodeBase64(slice));
  const joined = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
};

describe("sliceBase64", () => {
  it("splits into consecutive slices of at most the given size", () => {
    expect(sliceBase64("abcdef", 2)).toEqual(["ab", "cd", "ef"]);
    expect(sliceBase64("abcdefg", 3)).toEqual(["abc", "def", "g"]);
    expect(sliceBase64("abc", 10)).toEqual(["abc"]);
    expect(sliceBase64("", 4)).toEqual([]);
  });

  it("rejects a non-positive or fractional size", () => {
    expect(() => sliceBase64("abc", 0)).toThrow();
    expect(() => sliceBase64("abc", -1)).toThrow();
    expect(() => sliceBase64("abc", 1.5)).toThrow();
  });

  it("uses 524288 characters (a multiple of 4) by default", () => {
    expect(SUB_CHUNK_CHARS).toBe(512 * 1024);
    expect(SUB_CHUNK_CHARS % 4).toBe(0);
    const slices = sliceBase64("x".repeat(SUB_CHUNK_CHARS * 2 + 5));
    expect(slices).toHaveLength(3);
    expect(slices[0]).toHaveLength(SUB_CHUNK_CHARS);
    expect(slices[1]).toHaveLength(SUB_CHUNK_CHARS);
    expect(slices[2]).toHaveLength(5);
  });

  it("reassembles to the original string", () => {
    const data = toBase64(randomBytes(1000 * 1000 + 17));
    expect(sliceBase64(data).join("")).toBe(data);
  });
});

describe("daemon chunking assumption", () => {
  it("makes a full daemon chunk exactly 8 padding-free sub-chunks", () => {
    expect(CHUNK_BYTES % 3).toBe(0);
    const data = toBase64(randomBytes(CHUNK_BYTES));
    // 3 MiB of bytes is 4 MiB of base64, with no "=" because 3 MiB is a multiple of 3.
    expect(data).not.toContain("=");
    expect(data).toHaveLength((CHUNK_BYTES / 3) * 4);
    expect(data.length % SUB_CHUNK_CHARS).toBe(0);
    expect(sliceBase64(data)).toHaveLength(8);
    for (const slice of sliceBase64(data)) expect(slice).toHaveLength(SUB_CHUNK_CHARS);
  });

  it("keeps the padded final chunk's slices at multiples of 4 characters", () => {
    // 1000 bytes is not a multiple of 3, so the final daemon chunk ends in "=".
    const data = toBase64(randomBytes(1000));
    expect(data).toContain("=");
    const slices = sliceBase64(data);
    expect(slices).toHaveLength(1);
    expect(slices[0]).toHaveLength(data.length);
    expect(slices[0].length % 4).toBe(0);
    // A longer tail crosses slice boundaries; every slice is still a multiple of 4
    // because both the slice size and the padded base64 length are.
    const long = toBase64(randomBytes(CHUNK_BYTES * 2 + 1000));
    const longSlices = sliceBase64(long);
    for (const slice of longSlices.slice(0, -1)) expect(slice).toHaveLength(SUB_CHUNK_CHARS);
    expect(longSlices.at(-1)!.length % 4).toBe(0);
    expect(longSlices.join("")).toBe(long);
  });
});

describe("slice + decode round trip", () => {
  it.each([1, 2, 3, 4, 5, 1000, 524287, 524288, 524289, 1048576])(
    "decodes every sub-chunk back to the original bytes (%i bytes)",
    (length) => {
      const expected = randomBytes(length);
      const actual = decodeSlices(toBase64(expected));
      expect(Buffer.compare(actual, expected)).toBe(0);
    },
  );

  it("handles full daemon chunks followed by a padded final chunk", () => {
    // Mirrors the real host flow: each daemon chunk is sliced on its own.
    const bytes = randomBytes(CHUNK_BYTES * 2 + 7);
    const chunks = [
      bytes.subarray(0, CHUNK_BYTES),
      bytes.subarray(CHUNK_BYTES, CHUNK_BYTES * 2),
      bytes.subarray(CHUNK_BYTES * 2),
    ];
    const parts: Uint8Array[] = [];
    for (const chunk of chunks) {
      for (const slice of sliceBase64(toBase64(chunk))) parts.push(decodeBase64(slice));
    }
    const joined = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
    let offset = 0;
    for (const part of parts) {
      joined.set(part, offset);
      offset += part.length;
    }
    expect(offset).toBe(bytes.length);
    expect(Buffer.compare(joined, bytes)).toBe(0);
  });
});
