import { z } from 'zod';

/**
 * Contract amendment 2: the error body for every HTTP route.
 * Extra detail fields (e.g. `fields`, `agent`) are allowed and preserved.
 */
export const ApiErrorBody = z
  .object({ code: z.string().regex(/^[a-z][a-z0-9_]*$/), message: z.string() })
  .passthrough();

/** Inferred type of {@link ApiErrorBody}. */
export type ApiErrorBody = z.infer<typeof ApiErrorBody>;

/*
 * zod 3 string formats, pinned for the zod 4 upgrade: zod 4's own `url()` trims the value and
 * `datetime()` is stricter, which would change what persisted data and clients see.
 */

/** zod 3 `datetime()` date part: YYYY-MM-DD with leap-year checking. */
const ZOD3_DATE =
  '((\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-((0[13578]|1[02])-(0[1-9]|[12]\\d|3[01])|(0[469]|11)-(0[1-9]|[12]\\d|30)|(02)-(0[1-9]|1\\d|2[0-8])))';
/** zod 3 `datetime()` time part: HH:MM with optional seconds and any fraction. */
const ZOD3_TIME = '([01]\\d|2[0-3]):[0-5]\\d(:[0-5]\\d(\\.\\d+)?)?';
/** zod 3 `datetime()`: UTC (`Z`) only. */
const ZOD3_DATETIME_PATTERN = new RegExp(`^${ZOD3_DATE}T${ZOD3_TIME}(Z)$`);
/** zod 3 `datetime({ offset: true })`: `Z` or a `+HH:MM` / `+HHMM` offset. */
const ZOD3_DATETIME_OFFSET_PATTERN = new RegExp(
  `^${ZOD3_DATE}T${ZOD3_TIME}(Z|([+-]\\d{2}:?\\d{2}))$`,
);
/** zod 3's message for a bad datetime. */
const INVALID_DATETIME = 'Invalid datetime';
/** zod 3's message for a bad URL. */
const INVALID_URL = 'Invalid url';

/** True when the WHATWG URL parser accepts `value` as-is (zod 3 `url()`). */
function parsesAsUrl(value: string): boolean {
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

/** A string zod 3's `z.string().datetime()` accepted (UTC `Z` only), with its message. */
export const Zod3Datetime = z.string().regex(ZOD3_DATETIME_PATTERN, { error: INVALID_DATETIME });

/** A string zod 3's `z.string().datetime({ offset: true })` accepted, with its message. */
export const Zod3DatetimeOffset = z
  .string()
  .regex(ZOD3_DATETIME_OFFSET_PATTERN, { error: INVALID_DATETIME });

/**
 * A string zod 3's `z.string().url()` accepted: anything `new URL()` parses. Unlike zod 4's
 * `url()` it neither trims the value nor strips tabs and newlines from it.
 */
export const Zod3Url = z.string().refine(parsesAsUrl, { error: INVALID_URL });

/*
 * zod 3 kept checking after a failed array `.max()` or number `.int()`. zod 4 aborts there: it
 * skips the items of an oversized array and any refinement of the enclosing object, so an error
 * body would name fewer fields. These report the same issue as zod 4's own check but continue.
 */

/** zod 3 ran an array's size check even when an item was invalid. */
const whenArray = (payload: z.core.ParsePayload): boolean => Array.isArray(payload.value);

/**
 * A non-aborting `.max(maximum)` for an array: use as `z.array(x).check(zod3MaxItems(n))`. It
 * runs even after an invalid item, as zod 3 did; its issue comes after the items' issues, where
 * zod 3 put it before them.
 * @param maximum - most items allowed.
 */
export const zod3MaxItems = (maximum: number): z.core.$ZodCheck<unknown[]> =>
  z.superRefine<unknown[]>(
    (value, ctx) => {
      if (value.length <= maximum) return;
      ctx.addIssue({ code: 'too_big', origin: 'array', maximum, inclusive: true, input: value });
    },
    { when: whenArray },
  );

/** A number zod 3's `z.number().int()` accepted; a non-integer does not stop later checks. */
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
