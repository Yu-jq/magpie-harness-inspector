import { parseRequest } from './vendor/context/parsers/index.ts';
import { contextDiff } from './vendor/context/diff.ts';
import { component } from './vendor/context/parsers/common.ts';
import { requestEntries } from './vendor/protocols.js';

export function protocol(path) {
  if (path.endsWith('/messages')) return 'anthropic';
  if (path.endsWith('/responses')) return 'responses';
  return 'chat';
}
function anthropic(body) {
  const messages = [];
  if (body.system) messages.push({ role: 'system', content: body.system });
  for (const message of body.messages || []) {
    if (!Array.isArray(message.content)) {
      messages.push(message);
      continue;
    }
    for (const block of message.content) {
      if (block.type === 'tool_use') {
        messages.push({
          role: 'assistant',
          tool_calls: [
            { id: block.id, function: { name: block.name, arguments: JSON.stringify(block.input) } },
          ],
        });
      } else if (block.type === 'tool_result') {
        messages.push({ role: 'tool', tool_call_id: block.tool_use_id, content: block.content });
      } else messages.push({ role: message.role, content: [block] });
    }
  }
  return parseRequest('chat', {
    ...body,
    messages,
    tools: body.tools?.map((tool) => ({ function: tool })),
  });
}
export function analyze(record) {
  const body = record.request.body;
  if (!body) return null;
  const kind = record.protocol;
  const parsed = kind === 'anthropic' ? anthropic(body) : parseRequest(kind, body);
  // Include native blocks and tool arguments in estimates even when message previews omit them.
  const parts = requestEntries(kind, body).map(({ key, index, message }) => {
    const value = index === null ? body[key] : body[key][index];
    const role = message.role;
    const native = Array.isArray(value?.content) ? value.content : [];
    const system = ['system', 'instructions', 'developer'].includes(role);
    const isResult = role === 'tool' || native.some((b) => b?.type === 'tool_result');
    const type = system ? 'system' : isResult ? 'tool_results' : 'messages';
    return component(type, index === null ? key : key + '[' + index + ']', value);
  });
  const tools = parsed.tools.map((tool, index) => ({ ...tool, name: tool.name + ' #' + index }));
  const components = [...parts, ...tools];
  const groups = {};
  for (const item of components) {
    const group = item.type === 'mcp_tools' ? 'tool' : item.type;
    groups[group] = (groups[group] || 0) + item.estimatedTokens;
  }
  return { components, groups, calls: parsed.toolCalls, kind: parsed.kind };
}
export function inspect(record, baseline) {
  const current = analyze(record);
  if (!current) return null;
  const previous = baseline && analyze(baseline);
  const delta = contextDiff(current.components, previous?.components);
  return {
    groups: current.groups,
    calls: current.calls,
    kind: current.kind,
    systemChanged: delta.systemHashChanged,
    toolsChanged: delta.toolHashChanged,
  };
}
export function usage(reply) {
  const counts = {};
  function read(payload) {
    const row = payload?.usage || payload?.response?.usage || payload?.message?.usage;
    if (!row) return;
    const input = row.input_tokens ?? row.prompt_tokens;
    if (input != null)
      counts.input = input + (row.cache_read_input_tokens || 0) + (row.cache_creation_input_tokens || 0);
    counts.output = row.output_tokens ?? row.completion_tokens ?? counts.output;
    counts.cached =
      row.input_tokens_details?.cached_tokens ??
      row.prompt_tokens_details?.cached_tokens ??
      row.cache_read_input_tokens ??
      counts.cached;
  }
  read(reply.body);
  for (const event of reply.events || []) read(event.data);
  return counts;
}
