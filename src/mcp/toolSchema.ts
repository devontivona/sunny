/**
 * Make a third-party MCP tool schema safe for the durable agent's validator.
 *
 * `@ai-sdk/workflow` rebuilds every tool inside its model step with a bare `new Ajv()`:
 * strict mode, draft-07 only, no `ajv-formats`. Any `format` (`uuid`, `date-time`, …) or a
 * newer `$schema` dialect makes `compile` THROW, which fails the whole model step — so one
 * valid but unlucky tool would kill every turn. We strip those, keeping `format` as a
 * description hint for the model. The MCP server still validates its own input.
 */

type Json = Record<string, unknown>;

/** Keywords whose value is a map of NAME → schema (the names are not keywords). */
const SCHEMA_MAPS = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas',
  'dependencies',
]);

/** Keywords whose value is literal data, never a schema. */
const LITERALS = new Set(['const', 'default', 'enum', 'examples']);

const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function sanitizeNode(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(sanitizeNode);
  if (!isObject(node)) return node;

  const out: Json = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === '$schema' || key === 'format') continue;
    if (LITERALS.has(key)) out[key] = value;
    else if (SCHEMA_MAPS.has(key) && isObject(value)) {
      out[key] = Object.fromEntries(
        Object.entries(value).map(([name, schema]) => [name, sanitizeNode(schema)]),
      );
    } else out[key] = sanitizeNode(value);
  }

  if (typeof node.format === 'string') {
    const hint = `(format: ${node.format})`;
    out.description = typeof node.description === 'string' ? `${node.description} ${hint}` : hint;
  }
  return out;
}

export function sanitizeToolSchema(schema: Json): Json {
  return sanitizeNode(schema) as Json;
}
