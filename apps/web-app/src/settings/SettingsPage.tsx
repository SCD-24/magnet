import { useEffect, useId, useRef, type ReactNode, type Ref, type RefObject } from 'react';

/** Props of SettingsPage. */
export interface SettingsPageProps {
  /** The page title, shown as the h1. */
  title: string;
  /** The title's ref, for pages that re-focus the title; an internal ref is used without it. */
  titleRef?: RefObject<HTMLHeadingElement | null>;
  /** One sentence under the title. */
  description: string;
  /** Longer help, shown under the description inside a Learn more disclosure. */
  learnMore?: ReactNode;
  /** The page's primary action, top right of the header. */
  actions?: ReactNode;
  /**
   * Ignored: every settings page shares one column so the title never moves between pages.
   * @deprecated Kept until the pages stop passing it.
   */
  width?: 'form' | 'list';
  /** Leaves the page; shown as a back button when given. */
  onBack?: () => void;
  children?: ReactNode;
}

/** Back to chat, when the page can be left. */
function BackButton({ onBack }: { onBack?: () => void }) {
  if (!onBack) return null;
  return (
    <button type="button" className="button button-sm" onClick={onBack}>
      Back to chat
    </button>
  );
}

/** The Learn more disclosure holding a page's longer help. */
function LearnMore({ children }: { children: ReactNode }) {
  return (
    <details className="settings-view-learn-more">
      <summary>Learn more</summary>
      {children}
    </details>
  );
}

/** The title's ref (the given one, else an internal one), focused when the page opens. */
function useFocusedTitleRef(titleRef?: RefObject<HTMLHeadingElement | null>) {
  const own = useRef<HTMLHeadingElement>(null);
  const ref = titleRef ?? own;
  useEffect(() => ref.current?.focus(), [ref]);
  return ref;
}

/** Title, description, Learn more and actions; the title takes focus when the page opens. */
function PageHeader({
  title,
  titleRef,
  description,
  learnMore,
  actions,
  onBack,
}: SettingsPageProps) {
  const ref = useFocusedTitleRef(titleRef);
  return (
    <header className="settings-view-header">
      <BackButton onBack={onBack} />
      <div className="settings-view-heading-row">
        <div className="settings-view-heading">
          <h1 ref={ref} tabIndex={-1}>
            {title}
          </h1>
          <p className="settings-view-description">{description}</p>
          {learnMore && <LearnMore>{learnMore}</LearnMore>}
        </div>
        {actions && <div className="settings-view-actions">{actions}</div>}
      </div>
    </header>
  );
}

/**
 * The shared frame of a settings page: the scrolling view, one left-aligned column shared by
 * every page, the header (back button, focused title, description, Learn more, actions), then
 * the content.
 * @param props - the title, texts, actions slot, back handler and content.
 * @returns the page.
 */
export function SettingsPage(props: SettingsPageProps) {
  return (
    <div className="files-view system-view">
      <div className="system-column settings-view">
        <PageHeader {...props} />
        {props.children}
      </div>
    </div>
  );
}

/** Props of SettingsSection. */
export interface SettingsSectionProps {
  /** The section heading, shown as the h2 that names the section. */
  title: ReactNode;
  /** A line under the heading. */
  description?: ReactNode;
  /** The heading's id; a generated one is used without it. */
  headingId?: string;
  /** Ref to the heading, for moving focus to it. */
  headingRef?: Ref<HTMLHeadingElement>;
  /** Ref to the section element. */
  sectionRef?: Ref<HTMLElement>;
  children?: ReactNode;
}

/**
 * One titled section of a settings page, labelled by its focusable h2.
 * @param props - the heading, description, ids, refs and content.
 * @returns the section.
 */
export function SettingsSection(props: SettingsSectionProps) {
  const generated = useId();
  const id = props.headingId ?? generated;
  return (
    <section ref={props.sectionRef} className="settings-view-section" aria-labelledby={id}>
      <div className="settings-view-section-heading">
        <h2 id={id} ref={props.headingRef} tabIndex={-1}>
          {props.title}
        </h2>
        {props.description && (
          <p className="settings-view-section-description">{props.description}</p>
        )}
      </div>
      {props.children}
    </section>
  );
}
