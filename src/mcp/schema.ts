export type McpSchema = {
  type: "object";
  properties: Record<string, { type: "string" | "number" | "boolean" }>;
  required?: string[];
  additionalProperties: false;
};

export function validateArguments(schema: McpSchema, value: unknown): Record<string, unknown> {
  if (value === undefined) value = {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("arguments must be an object");
  }
  const args = value as Record<string, unknown>;
  for (const required of schema.required ?? []) {
    if (!(required in args)) throw new Error(`missing required argument: ${required}`);
  }
  for (const [name, actual] of Object.entries(args)) {
    const property = schema.properties[name];
    if (!property) throw new Error(`unknown argument: ${name}`);
    if (typeof actual !== property.type || (property.type === "number" && !Number.isFinite(actual))) {
      throw new Error(`argument ${name} must be a ${property.type}`);
    }
  }
  return args;
}
