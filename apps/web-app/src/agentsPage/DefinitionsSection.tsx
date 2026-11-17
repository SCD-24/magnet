import { useEffect, useRef, useState } from 'react';
import type { SetupItem } from '../agents/setupsApi';
import type { AgentTemplateItem, AgentTemplatesApi } from './agentTemplatesApi';
import { SettingsSection } from '../settings/SettingsPage';
import { ConfirmDialog, type ConfirmDialogProps } from './ConfirmDialog';
import { TemplateCard } from './TemplateCard';
import { TemplateEditor } from './TemplateEditor';
import { LOAD_FAILED, useAgentTemplates, type AgentTemplatesState } from './useAgentTemplates';

/** The line under the section heading. */
export const DEFINITIONS_INTRO =
  'Starting points for new agents. Editing one does not change agents you already have.';
/** Confirmation text of Reset defaults. */
export const RESET_DEFAULTS_TEXT =
  'Restore the built-in definitions to their defaults? Your agents and your own definitions are not changed.';
const HEADING_ID = 'agent-definitions-heading';

/** Props of DefinitionsSection. */
export interface DefinitionsSectionProps {
  api: AgentTemplatesApi;
  onUnauthorized: () => void;
  /** Opens the New agent modal with this definition picked. */
  onCreateFrom: (key: string) => void;
  /** The setups a definition may start with. */
  listSetups: () => Promise<SetupItem[]>;
}

/** The open editor: a definition to edit, or `{}` to add one. */
type Editing = { template?: AgentTemplateItem } | null;
/** The open confirmation: reset or delete of one definition, or Reset defaults. */
type Confirming = { template: AgentTemplateItem } | { all: true } | null;

/** Dialog state, the status line, and a focus request for the heading after a card goes away. */
function useSectionState() {
  const [editing, setEditing] = useState<Editing>(null);
  const [confirming, setConfirming] = useState<Confirming>(null);
  const [status, setStatus] = useState('');
  const [focusRequest, setFocusRequest] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    // Runs after a closed dialog has restored focus, so the heading wins.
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

/** Texts and action of the Reset defaults confirmation. */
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

/** Texts of deleting one of the user's own definitions. */
function deleteTexts(title: string, done: Done): Omit<ConfirmTexts, 'confirm'> {
  return {
    title: 'Delete definition',
    message: `Delete ${title}? Your agents are not changed. This cannot be undone.`,
    confirmLabel: 'Delete',
    onDone: () => done(`${title} was deleted.`),
    failedText: 'Could not delete the definition. Try again.',
  };
}

/** Texts and action of resetting one built-in definition, or deleting one of the user's own. */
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

/** Texts and action of the open confirmation. */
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

/** The editor of the open definition, or of a new one. */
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

function Cards({ templates, state, onCreateFrom }: CardsProps) {
  if (templates.phase === 'loading') return <p role="status">Loading the agent definitions…</p>;
  if (templates.phase === 'error') return <LoadError retry={templates.retry} />;
  return (
    <ul className="agents-page-list">
      {templates.templates.map((template) => (
        <TemplateCard
          key={template.key}
          template={template}
          onEdit={() => state.setEditing({ template })}
          onRemove={() => state.setConfirming({ template })}
          onCreateFrom={() => onCreateFrom(template.key)}
        />
      ))}
    </ul>
  );
}

function Toolbar({ state }: { state: SectionState }) {
  return (
    <div className="app-actions">
      <button type="button" className="button" onClick={() => state.setEditing({})}>
        Add definition
      </button>
      <button type="button" className="button" onClick={() => state.setConfirming({ all: true })}>
        Reset defaults
      </button>
    </div>
  );
}

/**
 * The Agent definitions section of the Agents page: the user's starting points for new agents,
 * with edit, reset, delete, add and Reset defaults.
 * @param props - the definitions client, the expiry callback, the create-from handler and the
 *   setups list.
 * @returns the section.
 */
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
