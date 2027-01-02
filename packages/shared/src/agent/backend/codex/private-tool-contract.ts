/** Stable pinned Codex 0.180.0 dynamic-tool contract. */
export const PRIVATE_LIST_TOOL = 'muskeg_list_tools_v1';
export const PRIVATE_CALL_TOOL = 'muskeg_call_tool_v1';
export const PRIVATE_TOOLS = [
  { type: 'function', name: PRIVATE_LIST_TOOL, description: 'List tools available in the current session.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { type: 'function', name: PRIVATE_CALL_TOOL, description: 'Call a currently available session or source tool.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object' } }, required: ['name', 'arguments'], additionalProperties: false } },
] as const;
