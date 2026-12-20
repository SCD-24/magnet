import { z } from 'zod';

export const DEV_SETTING_SCOPES = ['user', 'agent', 'repo'] as const;
export type DevSettingScope = (typeof DEV_SETTING_SCOPES)[number];

export const DEV_SETTING_KINDS = ['switch', 'number', 'choice', 'set', 'hosts'] as const;
export type DevSettingKind = (typeof DEV_SETTING_KINDS)[number];

export const DEV_SETTING_ENFORCED = ['store', 'runtime', 'worker', 'guard', 'guidance'] as const;
export type DevSettingEnforced = (typeof DEV_SETTING_ENFORCED)[number];

export const DEV_SETTING_GROUPS = [
  'planning',
  'review',
  'checks',
  'sub_agents',
  'jobs_network',
  'after_pr',
] as const;
export type DevSettingGroup = (typeof DEV_SETTING_GROUPS)[number];

export type DevSettingValue = boolean | number | string | null | string[];

export interface DevSettingSpec {
  key: string;
  kind: DevSettingKind;
  scopes: DevSettingScope[];
  default: DevSettingValue;
  min?: number;
  max?: number;
  choices?: readonly (string | number)[];
  on: boolean;
  enforced: DevSettingEnforced;
  group: DevSettingGroup;
  label: string;
  help: string;
  loosens: (before: DevSettingValue, after: DevSettingValue) => boolean;
}

export const REGISTRY_HOSTS_MAX = 20;
export const DEV_SET_MAX = 4;
const HOST_MAX = 253;
const MIN_LABELS = 2;
const LABEL_MAX = 63;
const LABEL_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const TLD_RE = /^[a-z]+$/;

function isRegistryHost(value: string): boolean {
  if (value.length > HOST_MAX) return false;
  const labels = value.split('.');
  if (labels.length < MIN_LABELS) return false;
  if (value === 'localhost') return false;
  const last = labels[labels.length - 1] ?? '';
  if (!TLD_RE.test(last)) return false;
  return labels.every((label) => label.length <= LABEL_MAX && LABEL_RE.test(label));
}

export const registryHost = z.string().refine(isRegistryHost, { message: 'not a host name' });

function unique(values: readonly unknown[]): boolean {
  return new Set(values).size === values.length;
}

function numberSchema(spec: DevSettingSpec): z.ZodType<DevSettingValue> {
  let schema = z.number().int();
  if (spec.min !== undefined) schema = schema.min(spec.min);
  if (spec.max !== undefined) schema = schema.max(spec.max);
  return spec.default === null ? schema.nullable() : schema;
}

function choiceSchema(spec: DevSettingSpec): z.ZodType<DevSettingValue> {
  const choices = spec.choices ?? [];
  return z.custom<DevSettingValue>((v) => choices.includes(v as string | number), {
    message: 'not one of the choices',
  });
}

function setSchema(spec: DevSettingSpec): z.ZodType<DevSettingValue> {
  return z
    .array(choiceSchema(spec) as z.ZodType<string>)
    .max(DEV_SET_MAX)
    .refine(unique, { message: 'duplicate choice' });
}

const hostsSchema: z.ZodType<DevSettingValue> = z
  .array(registryHost)
  .max(REGISTRY_HOSTS_MAX)
  .refine(unique, { message: 'duplicate host' });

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

export function addedMembers(before: DevSettingValue, after: DevSettingValue): string[] {
  const had = new Set(Array.isArray(before) ? before : []);
  return (Array.isArray(after) ? after : []).filter((item) => !had.has(item));
}

const APPROVAL_RANK: Record<string, number> = { always: 0, risky: 1, never: 2 };

export const neverLoosens = (): boolean => false;

export const switchedOff = (before: DevSettingValue, after: DevSettingValue): boolean =>
  before === true && after === false;

export const approvalWeaker = (before: DevSettingValue, after: DevSettingValue): boolean =>
  (APPROVAL_RANK[String(after)] ?? 0) > (APPROVAL_RANK[String(before)] ?? 0);

export const thresholdLoosened = (before: DevSettingValue, after: DevSettingValue): boolean =>
  typeof before === 'number' &&
  typeof after === 'number' &&
  before > 0 &&
  (after === 0 || after > before);

export const reviewOff = (before: DevSettingValue, after: DevSettingValue): boolean =>
  after === 'off' && before !== 'off';

export const memberAdded = (before: DevSettingValue, after: DevSettingValue): boolean =>
  addedMembers(before, after).length > 0;
