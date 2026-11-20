/**
 * Value schemas and helpers of the development settings catalogue: the shape of one spec, the
 * schema of one value per kind and the host-name rule. dev-settings.ts re-exports it and holds the
 * catalogue itself.
 */
import { z } from 'zod';

/** The scopes a setting row may live in. */
export const DEV_SETTING_SCOPES = ['user', 'agent', 'repo'] as const;
export type DevSettingScope = (typeof DEV_SETTING_SCOPES)[number];

/** The kinds of value a setting holds. */
export const DEV_SETTING_KINDS = ['switch', 'number', 'choice', 'set', 'hosts'] as const;
export type DevSettingKind = (typeof DEV_SETTING_KINDS)[number];

/** Where a setting takes effect. */
export const DEV_SETTING_ENFORCED = ['store', 'runtime', 'worker', 'guard', 'guidance'] as const;
export type DevSettingEnforced = (typeof DEV_SETTING_ENFORCED)[number];

/** The groups the settings are shown under. */
export const DEV_SETTING_GROUPS = [
  'planning',
  'review',
  'checks',
  'sub_agents',
  'jobs_network',
  'after_pr',
] as const;
export type DevSettingGroup = (typeof DEV_SETTING_GROUPS)[number];

/** One stored value: a switch, a number, a choice, a set of choices or a list of hosts. */
export type DevSettingValue = boolean | number | string | null | string[];

/** The facts of one setting. */
export interface DevSettingSpec {
  key: string;
  kind: DevSettingKind;
  scopes: DevSettingScope[];
  default: DevSettingValue;
  min?: number;
  max?: number;
  choices?: readonly (string | number)[];
  /** A key that is not on is not listed, accepted or shown: its enforcement is not shipped. */
  on: boolean;
  enforced: DevSettingEnforced;
  group: DevSettingGroup;
  /** At most 60 characters. */
  label: string;
  /** At most 200 characters, plain words, says what the default is. */
  help: string;
  /** True when changing the value from `before` to `after` lowers a safeguard. */
  loosens: (before: DevSettingValue, after: DevSettingValue) => boolean;
}

/** Most hosts the registry list holds. */
export const REGISTRY_HOSTS_MAX = 20;
/** Most choices a set holds. */
export const DEV_SET_MAX = 4;
const HOST_MAX = 253;
const MIN_LABELS = 2;
const LABEL_MAX = 63;
const LABEL_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const TLD_RE = /^[a-z]+$/;

/** True for a lower-case DNS name of two or more labels with a letters-only last label. */
function isRegistryHost(value: string): boolean {
  if (value.length > HOST_MAX) return false;
  const labels = value.split('.');
  if (labels.length < MIN_LABELS) return false;
  if (value === 'localhost') return false;
  const last = labels[labels.length - 1] ?? '';
  if (!TLD_RE.test(last)) return false;
  return labels.every((label) => label.length <= LABEL_MAX && LABEL_RE.test(label));
}

/** A host name: no address, port, wildcard, scheme, path or `localhost`. */
export const registryHost = z.string().refine(isRegistryHost, { message: 'not a host name' });

/** A list of unique values. */
function unique(values: readonly unknown[]): boolean {
  return new Set(values).size === values.length;
}

/** A number within the spec's limits; null is allowed only where the default is null. */
function numberSchema(spec: DevSettingSpec): z.ZodType<DevSettingValue> {
  let schema = z.number().int();
  if (spec.min !== undefined) schema = schema.min(spec.min);
  if (spec.max !== undefined) schema = schema.max(spec.max);
  return spec.default === null ? schema.nullable() : schema;
}

/** One of the spec's choices. */
function choiceSchema(spec: DevSettingSpec): z.ZodType<DevSettingValue> {
  const choices = spec.choices ?? [];
  return z.custom<DevSettingValue>((v) => choices.includes(v as string | number), {
    message: 'not one of the choices',
  });
}

/** A short list of unique choices. */
function setSchema(spec: DevSettingSpec): z.ZodType<DevSettingValue> {
  return z
    .array(choiceSchema(spec) as z.ZodType<string>)
    .max(DEV_SET_MAX)
    .refine(unique, { message: 'duplicate choice' });
}

/** A short list of unique host names. */
const hostsSchema: z.ZodType<DevSettingValue> = z
  .array(registryHost)
  .max(REGISTRY_HOSTS_MAX)
  .refine(unique, { message: 'duplicate host' });

/** The zod schema of one value of the given spec. */
export function specValueSchema(spec: DevSettingSpec): z.ZodType<DevSettingValue> {
  switch (spec.kind) {
    case 'switch':
      return z.boolean();
    case 'number':
      return numberSchema(spec);
    case 'choice':
      return choiceSchema(spec);
    case 'set':
      return setSchema(spec);
    case 'hosts':
      return hostsSchema;
  }
}

/** The members of `after` that `before` lacks; a non-list counts as empty. */
export function addedMembers(before: DevSettingValue, after: DevSettingValue): string[] {
  const had = new Set(Array.isArray(before) ? before : []);
  return (Array.isArray(after) ? after : []).filter((item) => !had.has(item));
}

const APPROVAL_RANK: Record<string, number> = { always: 0, risky: 1, never: 2 };

/** A change that never loosens. */
export const neverLoosens = (): boolean => false;

/** True when a switch goes from on to off. */
export const switchedOff = (before: DevSettingValue, after: DevSettingValue): boolean =>
  before === true && after === false;

/** True when plan approval moves to a weaker mode. */
export const approvalWeaker = (before: DevSettingValue, after: DevSettingValue): boolean =>
  (APPROVAL_RANK[String(after)] ?? 0) > (APPROVAL_RANK[String(before)] ?? 0);

/** True when the task threshold goes from on to off or to a higher number. */
export const thresholdLoosened = (before: DevSettingValue, after: DevSettingValue): boolean =>
  typeof before === 'number' &&
  typeof after === 'number' &&
  before > 0 &&
  (after === 0 || after > before);

/** True when review is switched off. */
export const reviewOff = (before: DevSettingValue, after: DevSettingValue): boolean =>
  after === 'off' && before !== 'off';

/** True when a list gains a member. */
export const memberAdded = (before: DevSettingValue, after: DevSettingValue): boolean =>
  addedMembers(before, after).length > 0;
