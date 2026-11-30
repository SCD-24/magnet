import type { Theme } from '@magnet/api-contract';
import { isMacPlatform } from '../../account/useSettingsShortcut';
import { resolveSettingsTarget } from '../../settingsLink';
import type { ThemeState } from '../../theme/ThemeProvider';
import { shortcutLabel } from '../useQuickSwitcher';
import { failureText } from './failureText';
import type { CommandArgs, CommandContext, NoticeItem, SlashCommand } from './types';

export const SIGN_OUT_FAILED_TEXT = "Couldn't sign out. Try again.";

const BOTH = ['room', 'chat'] as const;

/** What the user types for each theme; 'system' is stored as 'auto'. */
const THEMES: ReadonlyMap<string, Theme> = new Map([
  ['light', 'light'],
  ['dark', 'dark'],
  ['system', 'auto'],
]);

function themeName(theme: Theme): string {
  return theme === 'auto' ? 'system' : theme;
}

function shortcuts(): NoticeItem[] {
  const mod = isMacPlatform() ? '⌘' : 'Ctrl+';
  const shift = isMacPlatform() ? '⇧' : 'Shift+';
  return [
    { label: shortcutLabel(), detail: 'Quick switcher' },
    { label: `${mod}${shift}I`, detail: 'Open or close the agent panel' },
    { label: `${mod}N`, detail: 'New agent' },
    { label: 'Enter', detail: 'Send' },
    { label: 'Shift+Enter', detail: 'New line' },
    { label: `${mod}Enter`, detail: 'Send now (stops what is running)' },
  ];
}

type ThemeControl = Pick<ThemeState, 'theme' | 'setTheme'>;

function offerThemes(ctx: CommandContext, control: ThemeControl): void {
  ctx.notify({
    title: `Theme: ${themeName(control.theme)}`,
    actions: [...THEMES].map(([label, theme]) => ({
      label,
      run: () => control.setTheme(theme),
    })),
  });
}

function runTheme(ctx: CommandContext, args: CommandArgs, control: ThemeControl): void {
  const wanted = args.raw.toLowerCase();
  if (wanted === '') return offerThemes(ctx, control);
  const theme = THEMES.get(wanted);
  if (!theme) return ctx.notify({ title: 'Usage: /theme [light|dark|system]', tone: 'error' });
  control.setTheme(theme);
  ctx.notify({ title: `Theme set to ${wanted}` });
}

/**
 * Builds /theme, which needs the theme state of the app (`useTheme`).
 * @param current - the theme state, read when the command runs.
 * @returns the command.
 */
export function createThemeCommand(current: () => ThemeControl): SlashCommand {
  return {
    name: 'theme',
    surfaces: BOTH,
    argsHint: '[light|dark|system]',
    description: 'Change the theme',
    run: (ctx, args) => runTheme(ctx, args, current()),
  };
}

async function signOut(ctx: CommandContext): Promise<void> {
  try {
    await ctx.navigation.signOut();
  } catch (error) {
    ctx.notify({ title: failureText(error, SIGN_OUT_FAILED_TEXT), tone: 'error' });
  }
}

function confirmSignOut(ctx: CommandContext): void {
  ctx.notify({
    title: 'Sign out?',
    body: 'Dismiss this notice to stay signed in.',
    actions: [{ label: 'Sign out', run: () => void signOut(ctx) }],
  });
}

/** The app commands; /theme comes from {@link createThemeCommand}. */
export const appCommands: readonly SlashCommand[] = [
  {
    name: 'settings',
    surfaces: BOTH,
    description: 'Open Settings',
    run: (ctx) => {
      const target = resolveSettingsTarget('');
      if (target) ctx.openSettings(target);
    },
  },
  {
    name: 'keys',
    surfaces: BOTH,
    description: 'List keyboard shortcuts',
    run: (ctx) => ctx.notify({ title: 'Keyboard shortcuts', items: shortcuts() }),
  },
  { name: 'logout', surfaces: BOTH, description: 'Sign out', run: confirmSignOut },
];
