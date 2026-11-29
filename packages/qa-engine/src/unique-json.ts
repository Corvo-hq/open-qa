// Inspect keys before JSON.parse can silently discard earlier occurrences. Each
// object has its own scope; decoding string tokens also catches Unicode aliases.
export function parseUniqueJson(text: string): unknown {
  const scopes: (Set<string> | null)[] = [];
  for (const token of text.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}[\]]/g)) {
    const value = token[0];
    if (value === "{") scopes.push(new Set());
    else if (value === "[") scopes.push(null);
    else if (value === "}" || value === "]") scopes.pop();
    else if (/^[\x20\t\r\n]*:/.test(text.slice(token.index + value.length))) {
      const keys = scopes.at(-1);
      const key: string = JSON.parse(value);
      if (keys?.has(key)) throw new Error("Duplicate JSON key");
      keys?.add(key);
    }
  }
  return JSON.parse(text);
}
