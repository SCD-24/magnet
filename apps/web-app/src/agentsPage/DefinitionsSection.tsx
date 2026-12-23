import { useEffect, useMemo, useRef, useState } from 'react';
import type { SetupItem } from '../agents/setupsApi';
import type { AgentTemplateItem, AgentTemplatesApi } from './agentTemplatesApi';
import { SettingsFilterBar, type FilterOption } from '../settings/SettingsFilterBar';
import { SettingsSection } from '../settings/SettingsPage';
import { ConfirmDialog, type ConfirmDialogProps } from './ConfirmDialog';
import { TemplateCard } from './TemplateCard';
import { TemplateEditor } from './TemplateEditor';
import { LOAD_FAILED, useAgentTemplates, type AgentTemplatesState } from './useAgentTemplates';

export const DEFINITIONS_INTRO =
  'Starting points for new agents. Editing one does not change agents you already have.';
export const RESET_DEFAULTS_TEXT =
  'Restore the built-in definitions to their defaults? Your agents and your own definitions are not changed.';
const HEADING_ID = 'agent-definitions-heading';

export interface DefinitionsSectionProps {
  api: AgentTemplatesApi;
  onUnauthorized: () => void;
  onCreateFrom: (key: string) => void;
  listSetups: () => Promise<SetupItem[]>;
}

type Editing = { template?: AgentTemplateItem } | null;
type Confirming = { template: AgentTemplateItem } | { all: true } | null;

function useSectionState() {
  const [editing, setEditing] = useState<Editing>(null);
  const [confirming, setConfirming] = useState<Confirming>(null);
  const [status, setStatus] = useState('');
  const [focusRequest, setFocusRequest] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focusRequest > 0) heading.current?.focus();
  }, [focusRequest]);
  const done = (text: string): void => {
    setStatus(text);
    setConfirming(null);
    setFocusRequest((count) => count + 1);
  };
  return { editing, setEditing, confirming, setConfirming, status, setStatus, heading, done };
}

type SectionState = ReturnType<typeof useSectionState>;

type ConfirmTexts = Pick<
  ConfirmDialogProps,
  'title' | 'message' | 'confirmLabel' | 'confirm' | 'onDone' | 'failedText'
>;
type Done = (text: string) => void;

function resetAllProps(templates: AgentTemplatesState, done: Done): ConfirmTexts {
  return {
    title: 'Reset defaults',
    message: RESET_DEFAULTS_TEXT,
    confirmLabel: 'Reset defaults',
    confirm: templates.resetDefaults,
    onDone: () => done('The built-in definitions were restored to their defaults.'),
    failedText: 'Could not reset the definitions. Try again.',
  };
}

function deleteTexts(title: string, done: Done): Omit<ConfirmTexts, 'confirm'> {
  return {
    title: 'Delete definition',
    message: `Delete ${title}? Your agents are not changed. This cannot be undone.`,
    confirmLabel: 'Delete',
    onDone: () => done(`${title} was deleted.`),
    failedText: 'Could not delete the definition. Try again.',
  };
}

function removeOneProps(
  template: AgentTemplateItem,
  templates: AgentTemplatesState,
  done: Done,
): ConfirmTexts {
  const { builtin, title } = template;
  const confirm = (): Promise<void> => templates.remove(template.key);
  if (!builtin) return { ...deleteTexts(title, done), confirm };
  return {
    confirm,
    title: 'Reset to default',
    message: `Reset ${title} to its default texts? Your agents are not changed.`,
    confirmLabel: 'Reset to default',
    onDone: () => done(`${title} was reset to its default.`),
    failedText: 'Could not reset the definition. Try again.',
  };
}

function confirmProps(
  confirming: NonNullable<Confirming>,
  templates: AgentTemplatesState,
  done: Done,
): ConfirmTexts {
  if ('all' in confirming) return resetAllProps(templates, done);
  return removeOneProps(confirming.template, templates, done);
}

interface DialogsProps {
  state: SectionState;
  templates: AgentTemplatesState;
  onUnauthorized: () => void;
  listSetups: () => Promise<SetupItem[]>;
}

function EditorSlot({ state, templates, onUnauthorized, listSetups }: DialogsProps) {
  const { editing } = state;
  if (!editing) return null;
  const key = editing.template?.key ?? null;
  const saved = (texts: { title: string }): void => {
    state.setEditing(null);
    state.setStatus(`${texts.title} was saved.`);
  };
  return (
    <TemplateEditor
      template={editing.template}
      save={(texts) => templates.save(key, texts)}
      listSetups={listSetups}
      onUnauthorized={onUnauthorized}
      onClose={() => state.setEditing(null)}
      onSaved={saved}
    />
  );
}

function Dialogs(props: DialogsProps) {
  const { state, templates, onUnauthorized } = props;
  if (state.editing) return <EditorSlot {...props} />;
  if (!state.confirming) return null;
  return (
    <ConfirmDialog
      {...confirmProps(state.confirming, templates, state.done)}
      onUnauthorized={onUnauthorized}
      onClose={() => state.setConfirming(null)}
    />
  );
}

function LoadError({ retry }: { retry: () => void }) {
  return (
    <div className="files-error" role="alert">
      <p>{LOAD_FAILED}</p>
      <button type="button" className="button" onClick={retry}>
        Try again
      </button>
    </div>
  );
}

interface CardsProps {
  templates: AgentTemplatesState;
  state: SectionState;
  onCreateFrom: (key: string) => void;
}

type TemplateFilter = 'all' | 'builtin' | 'custom' | 'customized';

function templateMatches(t: AgentTemplateItem, query: string, filter: TemplateFilter): boolean {
  if (filter === 'builtin' && !t.builtin) return false;
  if (filter === 'custom' && t.builtin) return false;
  if (filter === 'customized' && !t.customized) return false;
  if (!query) return true;
  const hay = `${t.title} ${t.description} ${t.cardDescription} ${t.instructions}`.toLowerCase();
  return query
    .split(/\s+/)
    .filter(Boolean)
    .every((term) => hay.includes(term));
}

function templateFilters(list: AgentTemplateItem[]): FilterOption<TemplateFilter>[] {
  const builtin = list.filter((t) => t.builtin).length;
  const customized = list.filter((t) => t.customized).length;
  return [
    { id: 'all', label: 'All', count: list.length },
    { id: 'builtin', label: 'Built-in', count: builtin },
    { id: 'custom', label: 'Custom', count: list.length - builtin },
    { id: 'customized', label: 'Customized', count: customized },
  ];
}

const EMPTY_TEMPLATES: AgentTemplateItem[] = [];

function Cards({ templates, state, onCreateFrom }: CardsProps) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<TemplateFilter>('all');
  const trimmed = query.trim().toLowerCase();
  const list = templates.phase === 'ready' ? templates.templates : EMPTY_TEMPLATES;
  const visible = useMemo(
    () => list.filter((template) => templateMatches(template, trimmed, filter)),
    [list, trimmed, filter],
  );
  if (templates.phase === 'loading') return <p role="status">Loading the agent definitions…</p>;
  if (templates.phase === 'error') return <LoadError retry={templates.retry} />;
  const filtered = trimmed !== '' || filter !== 'all';
  return (
    <>
      {list.length > 0 && (
        <SettingsFilterBar
          searchLabel="Search definitions"
          searchPlaceholder="Search by title, description or instructions…"
          query={query}
          onQueryChange={setQuery}
          filters={templateFilters(list)}
          activeFilter={filter}
          onFilterChange={setFilter}
          filterGroupLabel="Filter definitions"
          summary={filtered ? `Showing ${visible.length} of ${list.length} definitions` : undefined}
        />
      )}
      {visible.length === 0 ? (
        <div className="empty-state">
          <p className="settings-empty">No definitions match your filter.</p>
          <button
            type="button"
            className="button button-sm"
            onClick={() => {
              setQuery('');
              setFilter('all');
            }}
          >
            Clear filters
          </button>
        </div>
      ) : (
        <ul className="agents-page-list settings-card-grid">
          {visible.map((template) => (
            <TemplateCard
              key={template.key}
              template={template}
              onEdit={() => state.setEditing({ template })}
              onRemove={() => state.setConfirming({ template })}
              onCreateFrom={() => onCreateFrom(template.key)}
            />
          ))}
        </ul>
      )}
    </>
  );
}

function Toolbar({ state }: { state: SectionState }) {
  return (
    <div className="app-actions">
      <button type="button" className="button button-primary" onClick={() => state.setEditing({})}>
        Add definition
      </button>
      <button type="button" className="button" onClick={() => state.setConfirming({ all: true })}>
        Reset defaults
      </button>
    </div>
  );
}

export function DefinitionsSection(props: DefinitionsSectionProps) {
  const { api, onUnauthorized, onCreateFrom, listSetups } = props;
  const templates = useAgentTemplates(api, onUnauthorized);
  const state = useSectionState();
  return (
    <SettingsSection
      title="Agent definitions"
      description={DEFINITIONS_INTRO}
      headingId={HEADING_ID}
      headingRef={state.heading}
    >
      <Toolbar state={state} />
      <p className="system-status" role="status">
        {state.status}
      </p>
      <Cards templates={templates} state={state} onCreateFrom={onCreateFrom} />
      <Dialogs
        state={state}
        templates={templates}
        onUnauthorized={onUnauthorized}
        listSetups={listSetups}
      />
    </SettingsSection>
  );
}
