import { SETTINGS_PAGES, type SettingsPageId } from './settingsRoutes';

export interface SettingsSearchEntry {
  readonly id: string;
  readonly page: SettingsPageId;
  readonly row?: string;
  readonly title: string;
  readonly pageLabel: string;
  readonly keywords: string;
}

interface SectionSpec {
  readonly page: SettingsPageId;
  readonly row?: string;
  readonly title: string;
  readonly keywords: string;
}

const SECTIONS: ReadonlyArray<SectionSpec> = [
  {
    page: 'account',
    row: 'model-providers',
    title: 'Model providers',
    keywords: 'anthropic claude openai openrouter gemini api key subscription',
  },
  {
    page: 'account',
    row: 'web-search',
    title: 'Web search',
    keywords: 'brave search api key web',
  },
  {
    page: 'account',
    row: 'decisions',
    title: 'Decisions & model tiers',
    keywords: 'decider routing fast balanced deep tier typesafe sub-agents',
  },
  {
    page: 'account',
    row: 'search-memory',
    title: 'Search and memory',
    keywords: 'embeddings retrieval index vector memory',
  },
  {
    page: 'account',
    row: 'secrets',
    title: 'Secrets',
    keywords: 'tokens credentials headers bearer unattended routing vault',
  },
  {
    page: 'account',
    row: 'destination-allowlist',
    title: 'Allowed sites',
    keywords: 'egress allowlist hosts firewall outbound domains',
  },
  {
    page: 'account',
    row: 'destination-bundles',
    title: 'Site bundles',
    keywords: 'web-reach egress host lists bundles',
  },
  {
    page: 'account',
    row: 'pr-approval',
    title: 'Pull requests',
    keywords: 'pr merge approval follow up github',
  },
  {
    page: 'account',
    row: 'skip-all',
    title: 'Skip all approvals',
    keywords: 'auto approve gate enforce bypass',
  },
  {
    page: 'account',
    row: 'agent-budget',
    title: 'Default budget for agents',
    keywords: 'daily monthly spend limit cost cap dollars',
  },
  {
    page: 'account',
    row: 'linked-channels',
    title: 'Linked channels',
    keywords: 'slack teams email sms notifications link code identity',
  },
  {
    page: 'appearance',
    row: 'appearance-theme',
    title: 'Theme',
    keywords: 'light dark auto color scheme mode display',
  },
  {
    page: 'agents',
    title: 'Your agents & templates',
    keywords: 'handles archived definitions create remove setup',
  },
  {
    page: 'usage',
    title: 'Usage & spend',
    keywords: 'tokens cost calls models cache 7d 30d 90d billing',
  },
  {
    page: 'skills',
    title: 'Built-in & custom skills',
    keywords: 'instructions prompts defaults history scope',
  },
  {
    page: 'tools',
    title: 'First-party tools',
    keywords: 'actions risk limit 120 web fetch files computer defaults',
  },
  {
    page: 'connections',
    title: 'Connected apps & custom connectors',
    keywords: 'mcp oauth api key integrations reconnect tools',
  },
  {
    page: 'lessons',
    title: 'Lessons & learning thresholds',
    keywords: 'brain memory shadow mode pinned archived groups',
  },
  {
    page: 'development',
    title: 'Planning, review, checks & standards',
    keywords: 'devflow gate waves test first registry hosts coding security',
  },
  {
    page: 'shared-computer',
    title: 'Shared computer & approved packages',
    keywords: 'vm restart reset system disk root apt packages shared files',
  },
  {
    page: 'agent-guidance',
    title: 'Agent guidance & computer facts',
    keywords: 'system prompt instructions default customized vm commands',
  },
  {
    page: 'people',
    title: 'Sign-ups, activity & feedback',
    keywords: 'admin approve reject pending users audit log bug reports',
  },
  {
    page: 'license',
    title: 'License & registration',
    keywords: 'key lease expiry tier account limit register renew',
  },
  {
    page: 'about',
    row: 'about-update',
    title: 'Version & how to update',
    keywords: 'build docker compose kubernetes skew release',
  },
];

const MAX_RESULTS = 8;

function pageLabelOf(id: SettingsPageId): string {
  return SETTINGS_PAGES.find((page) => page.id === id)?.label ?? id;
}

export function searchSettings(
  rawQuery: string,
  available: ReadonlyArray<SettingsPageId>,
): SettingsSearchEntry[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [];
  const terms = query.split(/\s+/).filter(Boolean);
  const allowed = new Set(available);
  const matches: SettingsSearchEntry[] = [];
  for (const spec of SECTIONS) {
    if (!allowed.has(spec.page)) continue;
    const pageLabel = pageLabelOf(spec.page);
    const haystack = `${spec.title} ${pageLabel} ${spec.keywords}`.toLowerCase();
    if (terms.every((term) => haystack.includes(term))) {
      matches.push({
        id: `${spec.page}:${spec.row ?? spec.title}`,
        page: spec.page,
        row: spec.row,
        title: spec.title,
        pageLabel,
        keywords: spec.keywords,
      });
    }
  }
  return matches.slice(0, MAX_RESULTS);
}
