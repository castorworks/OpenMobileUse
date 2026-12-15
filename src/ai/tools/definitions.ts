import type { Tool } from '../models/chat.js';
export function tool(
  id: string,
  name: string,
  description: string,
  fields: Record<string, string[]> = {},
): Tool {
  const args = { observationId: [id], ...fields };
  return {
    type: 'function',
    function: {
      name,
      description,
      parameters: {
        type: 'object',
        required: Object.keys(args),
        additionalProperties: false,
        properties: Object.fromEntries(
          Object.entries(args).map(([k, values]) => [k, { type: 'string', enum: values }]),
        ),
      },
    },
  };
}
export function decode(tools: Tool[], name: string, raw: string) {
  const schema = tools.find((t) => t.function.name === name)?.function.parameters;
  if (!schema) return 'TOOL_UNAVAILABLE';
  let args;
  try {
    args = JSON.parse(raw);
  } catch {
    return 'INVALID_ARGUMENTS';
  }
  if (
    !args ||
    typeof args !== 'object' ||
    Array.isArray(args) ||
    schema.required.some((k) => !Object.hasOwn(args, k)) ||
    Object.keys(args).some((k) => !Object.hasOwn(schema.properties, k))
  )
    return 'INVALID_ARGUMENTS';
  if (args.observationId !== (schema.properties.observationId as { enum: string[] }).enum[0])
    return 'STALE_OBSERVATION';
  // Providers can ignore JSON Schema. Enforce the same constraints locally
  // before invoking a device method, including read-only app discovery.
  for (const [key, value] of Object.entries(args)) {
    const field = schema.properties[key];
    if (field.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < field.minimum || value > field.maximum)
        return 'INVALID_ARGUMENTS';
    } else if (typeof value !== 'string' ||
        (field.enum && !field.enum.includes(value)) ||
        (field.maxLength !== undefined && value.length > field.maxLength) ||
        (field.pattern && !new RegExp(field.pattern).test(value))) {
      return 'INVALID_ARGUMENTS';
    }
  }
  return null;
}
