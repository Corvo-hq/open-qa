// Only image blocks in message content are encoded as pixels. A data URL
// inside a tool schema or tool arguments is billable text and must stay in the bound.
export function inputBound(body: Record<string, unknown>, imageLimit?: number) {
  const images = new WeakSet<object>();
  function markContent(content: unknown) {
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "tool_result") markContent(block.content);
      if (["image", "input_image", "image_url"].includes(block.type)) images.add(block);
    }
  }
  for (const messages of [body.input, body.messages]) {
    if (Array.isArray(messages)) for (const message of messages) markContent(message?.content);
  }

  let framing = 1024;
  const serialized = JSON.stringify(body, (_key, value) => {
    if (!value || typeof value !== "object") return value;
    framing += 32;
    if (
      ["item_reference", "input_file", "document", "file", "compaction"].includes(value.type) ||
      value.file_id ||
      value.container_id ||
      value.encrypted_content ||
      (value.id && Object.keys(value).every((k) => k === "id" || k === "type"))
    )
      throw new Error("Provider-side input references cannot be bounded");
    if (["image", "input_image", "image_url"].includes(value.type)) {
      if (!imageLimit) throw new Error("Configure max_image_tokens for image input");
      framing += imageLimit;
      if (images.has(value)) {
        if (value.type === "image" && value.source?.type === "base64")
          return { ...value, source: { ...value.source, data: "" } };
        if (typeof value.image_url === "string") return { ...value, image_url: "" };
        if (typeof value.image_url?.url === "string")
          return { ...value, image_url: { ...value.image_url, url: "" } };
      }
    }
    return value;
  });
  return Math.max(2000, framing + Buffer.byteLength(serialized));
}
