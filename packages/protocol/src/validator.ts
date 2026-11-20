import { readFileSync } from 'node:fs';
import Ajv2020Module from 'ajv/dist/2020.js';
import type { ValidateFunction } from 'ajv';
import addFormatsModule from 'ajv-formats';
import type { SchemaId } from './types.js';

type Ajv2020Instance = InstanceType<typeof Ajv2020Module.default>;

const Ajv2020 = (
  'default' in Ajv2020Module ? Ajv2020Module.default : Ajv2020Module
) as unknown as new (opts?: Record<string, unknown>) => Ajv2020Instance;

const addFormats = (
  'default' in addFormatsModule ? addFormatsModule.default : addFormatsModule
) as unknown as (ajv: Ajv2020Instance) => Ajv2020Instance;

const SCHEMA_FILES: Record<SchemaId, string> = {
  'token-claims': 'token-claims.schema.json',
  'task-plan': 'task-plan.schema.json',
  'runner-envelope': 'runner-envelope.schema.json',
  'skill-manifest': 'skill-manifest.schema.json',
};

const ajv = new Ajv2020({
  allErrors: true,
  strict: true,
});
addFormats(ajv);

const validators = new Map<SchemaId, ValidateFunction>();

for (const [schemaId, filename] of Object.entries(SCHEMA_FILES) as Array<
  [SchemaId, string]
>) {
  const raw = readFileSync(new URL(`../schemas/${filename}`, import.meta.url), 'utf8');
  const schema = JSON.parse(raw) as Record<string, unknown>;
  validators.set(schemaId, ajv.compile(schema));
}

export type ValidationResult<T> =
  | { ok: true; data: T }
  | { ok: false; errors: string[] };

/**
 * Validates a payload against one of the compiled JSON Schema Draft 2020-12 contracts.
 */
export function validateSchema<T>(
  schemaId: SchemaId,
  payload: unknown,
): ValidationResult<T> {
  const validate = validators.get(schemaId);
  if (!validate) {
    return { ok: false, errors: [`Unknown schemaId: ${schemaId}`] };
  }

  if (validate(payload)) {
    return { ok: true, data: payload as T };
  }

  const errors = (validate.errors ?? []).map((err) => {
    const path = err.instancePath || '/';
    return `${path} ${err.message ?? 'validation error'}`;
  });

  return {
    ok: false,
    errors: errors.length > 0 ? errors : ['Validation failed'],
  };
}
