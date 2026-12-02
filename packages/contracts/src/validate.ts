import type { TSchema, Static } from '@sinclair/typebox';
import { TypeCompiler } from '@sinclair/typebox/compiler';
import { JinxedError } from './errors';

const cache = new WeakMap<TSchema, ReturnType<typeof TypeCompiler.Compile>>();

/** Validates untrusted input against a contract schema; throws VALIDATION_ERROR (no input echo). */
export function parseContract<T extends TSchema>(schema: T, value: unknown): Static<T> {
  let c = cache.get(schema);
  if (!c) {
    c = TypeCompiler.Compile(schema);
    cache.set(schema, c);
  }
  if (!c.Check(value)) {
    const first = c.Errors(value).First();
    throw new JinxedError(
      'VALIDATION_ERROR',
      `invalid ${schema.$id ?? 'input'}${first ? ` at ${first.path || '/'}` : ''}`,
    );
  }
  return value as Static<T>;
}

export function isValid<T extends TSchema>(schema: T, value: unknown): value is Static<T> {
  let c = cache.get(schema);
  if (!c) {
    c = TypeCompiler.Compile(schema);
    cache.set(schema, c);
  }
  return c.Check(value);
}
