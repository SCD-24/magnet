import { z } from 'zod';

export const ApiErrorBody = z
  .object({ code: z.string().regex(/^[a-z][a-z0-9_]*$/), message: z.string() })
  .passthrough();

export type ApiErrorBody = z.infer<typeof ApiErrorBody>;

const ZOD3_DATE =
  '((\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-((0[13578]|1[02])-(0[1-9]|[12]\\d|3[01])|(0[469]|11)-(0[1-9]|[12]\\d|30)|(02)-(0[1-9]|1\\d|2[0-8])))';
const ZOD3_TIME = '([01]\\d|2[0-3]):[0-5]\\d(:[0-5]\\d(\\.\\d+)?)?';
const ZOD3_DATETIME_PATTERN = new RegExp(`^${ZOD3_DATE}T${ZOD3_TIME}(Z)$`);
const ZOD3_DATETIME_OFFSET_PATTERN = new RegExp(
  `^${ZOD3_DATE}T${ZOD3_TIME}(Z|([+-]\\d{2}:?\\d{2}))$`,
);
const INVALID_DATETIME = 'Invalid datetime';
const INVALID_URL = 'Invalid url';

function parsesAsUrl(value: string): boolean {
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

export const Zod3Datetime = z.string().regex(ZOD3_DATETIME_PATTERN, { error: INVALID_DATETIME });

export const Zod3DatetimeOffset = z
  .string()
  .regex(ZOD3_DATETIME_OFFSET_PATTERN, { error: INVALID_DATETIME });

export const Zod3Url = z.string().refine(parsesAsUrl, { error: INVALID_URL });

const whenArray = (payload: z.core.ParsePayload): boolean => Array.isArray(payload.value);

export const zod3MaxItems = (maximum: number): z.core.$ZodCheck<unknown[]> =>
  z.superRefine<unknown[]>(
    (value, ctx) => {
      if (value.length <= maximum) return;
      ctx.addIssue({ code: 'too_big', origin: 'array', maximum, inclusive: true, input: value });
    },
    { when: whenArray },
  );

export const Zod3Int = z.number().check((ctx) => {
  if (Number.isInteger(ctx.value)) return;
  const input = ctx.value;
  ctx.issues.push({
    code: 'invalid_type',
    expected: 'int',
    format: 'safeint',
    input,
    continue: true,
  });
});
