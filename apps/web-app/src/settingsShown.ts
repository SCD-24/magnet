import type { PageViewsProps } from './PageViews';
import type { SettingsPageId } from './settings/settingsRoutes';

type Props = Omit<PageViewsProps, 'onOpenAgent'>;

const ALWAYS: ReadonlyArray<SettingsPageId> = ['account', 'appearance', 'about'];

export function availableSettingsPages(props: Props): SettingsPageId[] {
  const offered: Array<[SettingsPageId, unknown]> = [
    ['agents', props.agentTemplates],
    ['usage', props.api],
    ['skills', props.skills],
    ['tools', props.tools],
    ['connections', props.connections],
    ['lessons', props.brain],
    ['development', props.developmentOn ? props.development : undefined],
    ['shared-computer', props.computer?.shared],
    ['agent-guidance', props.system],
    ['people', props.session.isAdmin ? props.admin : undefined],
    ['license', props.session.isAdmin ? true : undefined],
  ];
  const given = offered.filter(([, client]) => client !== undefined).map(([id]) => id);
  return [...ALWAYS, ...given];
}

export function settingsShown(props: Props): boolean {
  const { page } = props.settingsRoute;
  if (page === undefined) return false;
  if (page === 'people') return props.admin !== undefined;
  return availableSettingsPages(props).includes(page);
}
