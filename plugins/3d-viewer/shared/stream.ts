// Base64 sub-chunking for the HtmlFrame model transfer on native clients
// (client/native-viewport.tsx streams to the frame in engine/frame.ts).
//
// The daemon answers each model.chunk with base64 of CHUNK_BYTES raw bytes. CHUNK_BYTES is
// an exact multiple of 3, so only the final daemon chunk carries "=" padding. HtmlFrame
// messages cap at 4 MB and iOS WKWebView wants many small acknowledged writes, so every
// daemon chunk is split into SUB_CHUNK_CHARS-character slices: a multiple of 4, so each
// slice except possibly the last is padding-free and decodes to whole base64 groups.

/** Base64 characters per host-to-frame sub-chunk: 512 KiB of text, a multiple of 4. */
export const SUB_CHUNK_CHARS = 512 * 1024;

/** Splits `data` into consecutive slices of at most `size` characters. */
export function sliceBase64(data: string, size: number = SUB_CHUNK_CHARS): string[] {
  if (!Number.isInteger(size) || size <= 0) throw new Error("The sub-chunk size must be a positive integer.");
  const slices: string[] = [];
  for (let offset = 0; offset < data.length; offset += size) slices.push(data.slice(offset, offset + size));
  return slices;
}
