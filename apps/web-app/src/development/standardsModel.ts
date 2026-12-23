import {
  DEV_STANDARDS,
  DevStandardsDoc,
  STANDARD_GROUPS,
  type StandardGroup,
  type StandardValue,
} from '@magnet/api-contract/dev-standards';
import { ApiError, isUnauthorized } from '../api';

const SAVE_FAILED = 'That was not saved. Try again.';

type Group = Record<string, StandardValue>;

export function normalize(doc: DevStandardsDoc): DevStandardsDoc {
  const out: Partial<Record<StandardGroup, Group>> = {};
  for (const { id } of STANDARD_GROUPS) {
    const group: Group = {};
    for (const key of [...Object.keys(DEV_STANDARDS[id]), 'notes']) {
      const value = doc[id]?.[key];
      if (value !== undefined) group[key] = value;
    }
    if (Object.keys(group).length > 0) out[id] = group;
  }
  return out;
}

export function withValue(
  doc: DevStandardsDoc,
  group: StandardGroup,
  key: string,
  value: StandardValue | undefined,
): DevStandardsDoc {
  const next: Group = { ...doc[group] };
  if (value === undefined) delete next[key];
  else next[key] = value;
  return normalize({ ...doc, [group]: next });
}

export function invalidPaths(doc: DevStandardsDoc): Set<string> {
  const result = DevStandardsDoc.safeParse(doc);
  if (result.success) return new Set();
  return new Set(result.error.issues.map((issue) => issue.path.join('.')));
}

export function messageOf(error: unknown): string {
  if (!(error instanceof ApiError)) return SAVE_FAILED;
  const body = error.body as { message?: unknown } | null;
  return typeof body?.message === 'string' ? body.message : error.reason || SAVE_FAILED;
}

export function withExpiry<A extends unknown[], R>(
  call: (...args: A) => Promise<R>,
  onUnauthorized: () => void,
): (...args: A) => Promise<R> {
  return (...args) =>
    call(...args).catch((error: unknown) => {
      if (isUnauthorized(error)) onUnauthorized();
      throw error;
    });
}

export function groupMatchesQuery(group: (typeof STANDARD_GROUPS)[number], query: string): boolean {
  if (!query) return true;
  if (group.label.toLowerCase().includes(query)) return true;
  return Object.values(DEV_STANDARDS[group.id]).some((spec) =>
    `${spec.label} ${spec.help}`.toLowerCase().includes(query),
  );
}
