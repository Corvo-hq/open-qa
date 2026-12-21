// Only image blocks in message content are encoded as pixels. A data URL
// inside a tool schema or tool arguments is billable text and must stay in the bound.
export function inputBound(body: Record<string, unknown>, imageLimit?: number) {
  const images = new WeakSet<object>();
  // Only protocol items can reference stored provider input. Schemas and tool
  // arguments may use the same field names and are always counted as text.
  function inspect(items: unknown) {
    if (!Array.isArray(items)) return;
    for (const block of items) {
      if (!block || typeof block !== "object") continue;
      if (
        ["item_reference", "input_file", "document", "file", "compaction"].includes(block.type) ||
        block.file_id ||
        block.container_id ||
        block.source?.type === "file" ||
        (block.id && Object.keys(block).every((k) => k === "id" || k === "type"))
      )
        throw new Error("Provider-side input references cannot be bounded");
      if (["image", "input_image", "image_url"].includes(block.type)) images.add(block);
      inspect(block.content);
      if (block.type === "function_call_output") inspect(block.output);
    }
  }
  inspect(body.messages);
  inspect(body.system);
  inspect(body.input);

  let framing = 1024;
  const serialized = JSON.stringify(body, (_key, value) => {
    if (!value || typeof value !== "object") return value;
    framing += 32;
    if (images.has(value)) {
      if (!imageLimit) throw new Error("Configure max_image_tokens for image input");
      framing += imageLimit;
      if (value.type === "image" && value.source?.type === "base64")
        return { ...value, source: { ...value.source, data: "" } };
      if (typeof value.image_url === "string") return { ...value, image_url: "" };
      if (typeof value.image_url?.url === "string")
        return { ...value, image_url: { ...value.image_url, url: "" } };
    }
    return value;
  });
  return Math.max(2000, framing + Buffer.byteLength(serialized));
}
