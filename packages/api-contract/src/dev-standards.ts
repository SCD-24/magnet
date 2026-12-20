import { z } from 'zod';

export const STANDARD_GROUPS = [
  { id: 'coding', label: 'Coding' },
  { id: 'testing', label: 'Testing' },
  { id: 'security', label: 'Security' },
  { id: 'version_control', label: 'Version control' },
  { id: 'documentation', label: 'Documentation' },
  { id: 'performance', label: 'Performance' },
  { id: 'error_handling', label: 'Error handling' },
] as const;

export type StandardGroup = (typeof STANDARD_GROUPS)[number]['id'];

const GROUP_IDS = STANDARD_GROUPS.map((group) => group.id) as [StandardGroup, ...StandardGroup[]];

export const STANDARD_TEXT_MAX = 300;
export const STANDARD_NOTES_MAX = 1000;
export const STANDARDS_DOC_MAX_BYTES = 16000;
export const MAX_FILE_LINES_MIN = 50;
export const MAX_FILE_LINES_MAX = 5000;
export const MAX_FUNCTION_LINES_MIN = 5;
export const MAX_FUNCTION_LINES_MAX = 500;
export const MAX_NESTING_MIN = 1;
export const MAX_NESTING_MAX = 10;
export const MIN_COVERAGE_MAX = 100;

export type DevStandardSpec = {
  kind: 'number' | 'text' | 'switch';
  min?: number;
  max?: number;
  stricter?: 'lower' | 'higher' | 'on';
  label: string;
  help: string;
};

const num = (
  min: number,
  max: number,
  stricter: 'lower' | 'higher',
  label: string,
  help: string,
): DevStandardSpec => ({ kind: 'number', min, max, stricter, label, help });
const flag = (label: string, help: string): DevStandardSpec => ({
  kind: 'switch',
  stricter: 'on',
  label,
  help,
});
const text = (label: string, help: string): DevStandardSpec => ({ kind: 'text', label, help });

export const DEV_STANDARDS: Readonly<Record<StandardGroup, Record<string, DevStandardSpec>>> = {
  coding: {
    max_file_lines: num(
      MAX_FILE_LINES_MIN,
      MAX_FILE_LINES_MAX,
      'lower',
      'Longest file',
      'Most lines a source file may have.',
    ),
    max_function_lines: num(
      MAX_FUNCTION_LINES_MIN,
      MAX_FUNCTION_LINES_MAX,
      'lower',
      'Longest function',
      'Most lines a function may have.',
    ),
    max_nesting: num(
      MAX_NESTING_MIN,
      MAX_NESTING_MAX,
      'lower',
      'Deepest nesting',
      'Most levels of nested blocks.',
    ),
    naming: text('Naming', 'How names are chosen.'),
    comments: text('Comments', 'When and how to comment.'),
  },
  testing: {
    tests_with_change: flag('Tests with every change', 'A behaviour change ships tests.'),
    failing_test_first_for_bugfix: flag(
      'Failing test first for a bug fix',
      'A bug fix starts with a test that fails.',
    ),
    min_coverage_percent: num(
      0,
      MIN_COVERAGE_MAX,
      'higher',
      'Least coverage',
      'Lowest line coverage in percent.',
    ),
    test_naming: text('Test naming', 'How tests are named.'),
  },
  security: {
    no_secrets_in_code: flag('No secrets in code', 'Secrets stay out of code, logs and commits.'),
    validate_outside_input: flag(
      'Validate outside input',
      'Input from outside is checked before use.',
    ),
    dependency_policy: text('Dependency policy', 'When a new dependency is acceptable.'),
  },
  version_control: {
    commit_style: text('Commit style', 'How commit messages read.'),
    small_commits: flag('Small commits', 'Each commit holds one logical change.'),
    branch_naming: text('Branch naming', 'How branches are named.'),
  },
  documentation: {
    docs_with_change: flag('Docs with every change', 'A change updates the docs it touches.'),
    public_api_docs: flag('Document public API', 'Every public function has a doc comment.'),
    doc_style: text('Doc style', 'How docs are written.'),
  },
  performance: {
    no_quadratic_on_unbounded_input: flag(
      'No quadratic work on unbounded input',
      'Avoid work that grows with the square of unbounded input.',
    ),
    performance_notes: text('Performance notes', 'Extra performance guidance.'),
  },
  error_handling: {
    no_silent_catch: flag('No silent catch', 'A caught error is handled, logged or rethrown.'),
    error_style: text('Error style', 'How errors are raised and reported.'),
  },
};

export type StyleTextKey = { group: StandardGroup; key: string };

export const STYLE_TEXT_KEYS: readonly StyleTextKey[] = [
  { group: 'coding', key: 'naming' },
  { group: 'coding', key: 'comments' },
  { group: 'testing', key: 'test_naming' },
  { group: 'version_control', key: 'commit_style' },
  { group: 'version_control', key: 'branch_naming' },
  { group: 'documentation', key: 'doc_style' },
  { group: 'error_handling', key: 'error_style' },
];

export type StandardValue = number | string | boolean;

function valueSchema(spec: DevStandardSpec): z.ZodType<StandardValue> {
  if (spec.kind === 'switch') return z.boolean();
  if (spec.kind === 'text') return z.string().min(1).max(STANDARD_TEXT_MAX);
  return z.number().int().min(spec.min!).max(spec.max!);
}

function groupSchema(group: StandardGroup): z.ZodType<Record<string, StandardValue>> {
  const shape: Record<string, z.ZodType> = {
    notes: z.string().min(1).max(STANDARD_NOTES_MAX).optional(),
  };
  for (const [key, spec] of Object.entries(DEV_STANDARDS[group])) {
    shape[key] = valueSchema(spec).optional();
  }
  return z.object(shape).strict() as z.ZodType<Record<string, StandardValue>>;
}

function docShape(): Record<string, z.ZodType> {
  const shape: Record<string, z.ZodType> = {};
  for (const id of GROUP_IDS) shape[id] = groupSchema(id).optional();
  return shape;
}

export const DevStandardsDoc = z
  .object(docShape())
  .strict()
  .refine(
    (doc) => new TextEncoder().encode(JSON.stringify(doc)).length <= STANDARDS_DOC_MAX_BYTES,
    {
      error: `standards document is over ${STANDARDS_DOC_MAX_BYTES} bytes`,
    },
  ) as z.ZodType<Partial<Record<StandardGroup, Record<string, StandardValue>>>>;
export type DevStandardsDoc = z.infer<typeof DevStandardsDoc>;

export function emptyStandards(doc: DevStandardsDoc): boolean {
  return Object.values(doc).every(
    (group) => group === undefined || Object.keys(group).length === 0,
  );
}

export type RepoValueEffect = 'apply' | 'pending' | 'drop';

function isEmpty(value: StandardValue | null | undefined): boolean {
  return value === null || value === undefined || value === '';
}

function numberEffect(
  stricter: DevStandardSpec['stricter'],
  user: StandardValue | null | undefined,
  repo: StandardValue,
): RepoValueEffect {
  if (typeof repo !== 'number') return 'pending';
  if (typeof user !== 'number') return 'apply';
  const atLeastAsStrict = stricter === 'lower' ? repo <= user : repo >= user;
  return atLeastAsStrict ? 'apply' : 'pending';
}

export function repoValueEffect(
  group: StandardGroup,
  key: string,
  userValue: StandardValue | null | undefined,
  repoValue: StandardValue,
): RepoValueEffect {
  const spec = DEV_STANDARDS[group][key];
  if (spec === undefined) return 'pending';
  if (spec.kind === 'switch') return repoValue === true ? 'apply' : 'drop';
  if (spec.kind === 'number') return numberEffect(spec.stricter, userValue, repoValue);
  const style = STYLE_TEXT_KEYS.some((entry) => entry.group === group && entry.key === key);
  if (!style) return 'pending';
  return isEmpty(userValue) || userValue === repoValue ? 'apply' : 'pending';
}

const Source = z.enum(['user', 'agent', 'repo']);
const ValueSource = z.object({
  value: z.union([z.number(), z.string(), z.boolean()]),
  source: Source,
});
const GroupRecord = <T extends z.ZodType>(item: T) => z.partialRecord(z.enum(GROUP_IDS), item);

export const MergedStandards = z.object({
  groups: GroupRecord(z.record(z.string(), ValueSource)),
  notes: GroupRecord(z.array(z.object({ text: z.string(), source: Source }))),
  rules: z.object({
    maxFileLines: z.number().int().optional(),
    maxFunctionLines: z.number().int().optional(),
    maxNesting: z.number().int().optional(),
  }),
});
export type MergedStandards = z.infer<typeof MergedStandards>;

export const DecideRepoStandardsBody = z
  .object({ sha256: z.string().regex(/^[0-9a-f]{64}$/), approve: z.boolean() })
  .strict();
export type DecideRepoStandardsBody = z.infer<typeof DecideRepoStandardsBody>;

export const STANDARDS_ERROR_CODES = [
  'standards_invalid',
  'standards_changed',
  'standards_none',
] as const;
