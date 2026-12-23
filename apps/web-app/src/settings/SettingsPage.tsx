import { useEffect, useId, useRef, type ReactNode, type Ref, type RefObject } from 'react';

export interface SettingsPageProps {
  title: string;
  titleRef?: RefObject<HTMLHeadingElement | null>;
  description: string;
  learnMore?: ReactNode;
  actions?: ReactNode;
  width?: 'form' | 'list' | 'wide';
  onBack?: () => void;
  children?: ReactNode;
}

function BackButton({ onBack }: { onBack?: () => void }) {
  if (!onBack) return null;
  return (
    <button type="button" className="button button-sm" onClick={onBack}>
      Back to chat
    </button>
  );
}

function LearnMore({ children }: { children: ReactNode }) {
  return (
    <details className="settings-view-learn-more">
      <summary>Learn more</summary>
      {children}
    </details>
  );
}

function useFocusedTitleRef(titleRef?: RefObject<HTMLHeadingElement | null>) {
  const own = useRef<HTMLHeadingElement>(null);
  const ref = titleRef ?? own;
  useEffect(() => ref.current?.focus(), [ref]);
  return ref;
}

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

const WIDTH_CLASS: Record<NonNullable<SettingsPageProps['width']>, string> = {
  form: 'system-column settings-view',
  list: 'system-column settings-view settings-view-list',
  wide: 'system-column settings-view settings-view-wide',
};

export function SettingsPage(props: SettingsPageProps) {
  const className = WIDTH_CLASS[props.width ?? 'form'];
  return (
    <div className="files-view system-view">
      <div className={className}>
        <PageHeader {...props} />
        {props.children}
      </div>
    </div>
  );
}

export interface SettingsSectionProps {
  title: ReactNode;
  description?: ReactNode;
  headingId?: string;
  headingRef?: Ref<HTMLHeadingElement>;
  sectionRef?: Ref<HTMLElement>;
  children?: ReactNode;
}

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
