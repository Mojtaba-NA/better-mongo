import type { AnyField } from './field.ts';

export interface JsonSchemaOptions {
  /** Include required `createdAt`/`updatedAt` date properties. */
  timestamps?: boolean;
  /**
   * Reject documents carrying fields the schema does not declare.
   * Defaults to `false` (refuse undeclared fields), matching what the
   * runtime validation in `validate.ts` accepts.
   */
  additionalProperties?: boolean;
}

function bsonType(type: string, required: boolean): string | string[] {
  return required ? type : [type, 'null'];
}

function schemaOf(
  field: AnyField,
  required: boolean,
  additionalProperties: boolean,
): Record<string, unknown> {
  switch (field.kind) {
    case 'string':
      return { bsonType: bsonType('string', required) };
    case 'number':
      return { bsonType: bsonType('number', required) };
    case 'boolean':
      return { bsonType: bsonType('bool', required) };
    case 'date':
      return { bsonType: bsonType('date', required) };
    case 'enum': {
      const values = field.enumValues ?? [];
      return { enum: required ? [...values] : [...values, null] };
    }
    case 'objectId':
    case 'ref':
      return { bsonType: bsonType('objectId', required) };
    case 'array':
      return {
        bsonType: bsonType('array', required),
        items: field.elem !== undefined ? schemaOf(field.elem, true, additionalProperties) : {},
      };
    case 'subdoc':
      return {
        ...objectSchema(field.subDef ?? {}, additionalProperties),
        bsonType: bsonType('object', required),
      };
    case 'bigint':
      return { bsonType: bsonType('long', required) };
    case 'decimal':
      return { bsonType: bsonType('decimal', required) };
    case 'binary':
      return { bsonType: bsonType('binData', required) };
    case 'json':
    case 'bson':
      return {};
    case 'vector':
      return {
        bsonType: bsonType('array', required),
        items: { bsonType: 'number' },
        ...(field.vectorLength !== undefined
          ? { minItems: field.vectorLength, maxItems: field.vectorLength }
          : {}),
      };
    default: {
      const neverCheck: never = field.kind;
      throw new Error(`strict-mongo: unknown field kind ${String(neverCheck)}`);
    }
  }
}

function objectSchema(
  def: Record<string, AnyField>,
  additionalProperties: boolean,
): Record<string, unknown> {
  const required: string[] = [];
  const properties: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(def)) {
    properties[key] = schemaOf(field, field.required, additionalProperties);
    if (field.required) required.push(key);
  }
  return { bsonType: 'object', required, properties, additionalProperties };
}

/**
 * Build the `$jsonSchema` validator document for a schema definition —
 * the value of the `validator` key in a `collMod`/`create` command.
 * Required fields map to their BSON type; optional fields additionally
 * allow `null`, mirroring the runtime insert validation.
 */
export function toJsonSchema(
  def: Record<string, AnyField>,
  opts?: JsonSchemaOptions,
): { $jsonSchema: Record<string, unknown> } {
  const additionalProperties = opts?.additionalProperties ?? false;
  const body = objectSchema(def, additionalProperties);
  const required = ['_id', ...(body['required'] as string[])];
  const properties: Record<string, unknown> = {
    _id: { bsonType: 'objectId' },
    ...(body['properties'] as Record<string, unknown>),
  };
  if (opts?.timestamps === true) {
    properties['createdAt'] = { bsonType: 'date' };
    properties['updatedAt'] = { bsonType: 'date' };
    required.push('createdAt', 'updatedAt');
  }
  return {
    $jsonSchema: {
      bsonType: 'object',
      required,
      properties,
      additionalProperties,
    },
  };
}
