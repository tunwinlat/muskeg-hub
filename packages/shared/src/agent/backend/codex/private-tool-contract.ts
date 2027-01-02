/** Stable pinned Codex 0.180.0 dynamic-tool contract. */
export const PRIVATE_LIST_TOOL = 'muskeg_list_tools_v1';
export const PRIVATE_CALL_TOOL = 'muskeg_call_tool_v1';
/** Bounds apply before serializing or compiling source-controlled schemas. */
export function boundedPrivateJson(value: unknown, maxBytes: number): string | undefined {
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  let nodes = 0;
  while (stack.length) {
    const next = stack.pop()!;
    if (++nodes > 4096 || next.depth > 24) return undefined;
    if (typeof next.value === 'string' && next.value.length > maxBytes) return undefined;
    if (next.value && typeof next.value === 'object') {
      for (const [key, child] of Object.entries(next.value)) {
        if (key.length > maxBytes) return undefined;
        stack.push({ value: child, depth: next.depth + 1 });
      }
    }
  }
  try {
    const json = JSON.stringify(value);
    return json !== undefined && Buffer.byteLength(json, 'utf8') <= maxBytes ? json : undefined;
  } catch { return undefined; }
}
export const PRIVATE_TOOLS = [
  { type: 'function', name: PRIVATE_LIST_TOOL, description: 'List tools available in the current session.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { type: 'function', name: PRIVATE_CALL_TOOL, description: 'Call a currently available session or source tool.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object' } }, required: ['name', 'arguments'], additionalProperties: false } },
] as const;
