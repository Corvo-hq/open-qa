export const MAX_TOOL_ARGS_BYTES = 64 * 1024;
export const MAX_TOOL_NAME_CHARS = 128;
export const MAX_TOOL_TEXT_CHARS = 16_000;
export const MAX_TOOL_IMAGE_CHARS = 4 * 1024 * 1024;
export const MAX_FLOW_TEXT_CHARS = 2_000;
export const MAX_BLACKBOARD_VARS = 100;
export const MAX_VIEW_QUEUE_DEPTH = 32;

export function fitsJson(value: unknown, maxBytes = MAX_TOOL_ARGS_BYTES): boolean {
  try {
    const serialized = JSON.stringify(value);
    return serialized !== undefined && Buffer.byteLength(serialized, "utf8") <= maxBytes;
  } catch {
    return false;
  }
}

// Leave room for metadata even when JSON escaping or UTF-8 expands the text.
export function boundedToolText(
  value: string,
  preserveTail = false
): { text: string; truncated: boolean } {
  if (preserveTail && value.length > MAX_TOOL_TEXT_CHARS) {
    const half = Math.floor(MAX_TOOL_TEXT_CHARS / 2) - 16;
    return {
      text: boundedToolText(value.slice(0, half) + "\n[...truncated...]\n" + value.slice(-half))
        .text,
      truncated: true,
    };
  }
  let end = Math.min(value.length, MAX_TOOL_TEXT_CHARS);
  if (!fitsJson(value.slice(0, end), 48 * 1024)) {
    let low = 0;
    let high = end;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fitsJson(value.slice(0, middle), 48 * 1024)) low = middle;
      else high = middle - 1;
    }
    end = low;
  }
  // Do not split a UTF-16 surrogate pair at the boundary.
  if (end < value.length && /[\uD800-\uDBFF]/.test(value.charAt(end - 1))) end--;
  return { text: value.slice(0, end), truncated: end < value.length };
}
