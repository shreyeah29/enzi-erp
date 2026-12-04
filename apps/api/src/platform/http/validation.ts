import type { z } from 'zod';

/** Parse a request body or query with a Zod schema; ZodError is mapped to 400 by the ProblemFilter. */
export function parse<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  return schema.parse(value);
}
