import type { TextField, Tool } from '../loop/protocol.js';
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
// Only validated arguments may cross into an action handler. The function schema
// determines the individual fields and rejects all undeclared keys.
export type ToolArguments = Record<string, any>;
function validText(field: TextField, value: unknown) {
  return typeof value === 'string' && (!field.enum || field.enum.includes(value)) &&
    (field.maxLength === undefined || value.length <= field.maxLength) &&
    (!field.pattern || new RegExp(field.pattern).test(value));
}

export function validateCall(tools: Tool[], name: string, raw: string): string | ToolArguments {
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
  const observation = schema.properties.observationId;
  if (observation?.type !== 'string' || observation.enum?.length !== 1 || args.observationId !== observation.enum[0])
    return 'STALE_OBSERVATION';
  // Providers can ignore JSON Schema. Enforce the same constraints locally
  // before invoking a device method, including read-only app discovery.
  for (const [key, value] of Object.entries(args)) {
    const field = schema.properties[key];
    if (field.type === 'array') {
      if (!Array.isArray(value) || value.length > field.maxItems) return 'INVALID_ARGUMENTS';
      const item = field.items;
      if (item.type === 'string') {
        if (new Set(value).size !== value.length || value.some(ref => !validText(item, ref))) return 'INVALID_ARGUMENTS';
      } else {
        // Ordered conditions can repeat. Each is a closed record of bounded strings.
        for (const entry of value) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
              item.required.some(k => !Object.hasOwn(entry, k)) ||
              Object.entries(entry).some(([k, v]) => !Object.hasOwn(item.properties, k) ||
                !validText(item.properties[k], v))) return 'INVALID_ARGUMENTS';
        }
      }
    } else if (field.type === 'integer') {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) ||
          ('enum' in field ? !field.enum.includes(value) : value < field.minimum || value > field.maximum))
        return 'INVALID_ARGUMENTS';
    } else if (field.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < field.minimum || value > field.maximum)
        return 'INVALID_ARGUMENTS';
    } else if (!validText(field, value)) {
      return 'INVALID_ARGUMENTS';
    }
  }
  return args;
}

export function decode(tools: Tool[], name: string, raw: string) {
  const result = validateCall(tools, name, raw);
  return typeof result === 'string' ? result : null;
}
