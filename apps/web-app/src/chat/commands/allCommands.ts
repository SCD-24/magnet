import { useLayoutEffect, useMemo, useRef } from 'react';
import { useTheme } from '../../theme/ThemeProvider';
import { agentCommands } from './agentCommands';
import { appCommands, createThemeCommand } from './appCommands';
import { chatCommands, createHelpCommand } from './chatCommands';
import { createRegistry, type CommandRegistry } from './registry';
import { roomCommands } from './roomCommands';
import { settingsCommands } from './settingsCommands';
import { threadCommands } from './threadCommands';

/**
 * Builds the app's registry: the one place handler modules are registered, in /help order.
 * @param theme - the app's theme state, read when /theme runs.
 * @returns the registry of every command.
 */
export function createAppRegistry(
  theme: Parameters<typeof createThemeCommand>[0],
): CommandRegistry {
  const help = createHelpCommand((surface) => registry.list(surface));
  const registry: CommandRegistry = createRegistry(
    [help],
    chatCommands,
    agentCommands,
    roomCommands,
    threadCommands,
    settingsCommands,
    appCommands,
    [createThemeCommand(theme)],
  );
  return registry;
}

/**
 * The app's command registry, read by both composers (1:1 chat and room).
 * @returns the registry of every registered command.
 */
export function useCommandRegistry(): CommandRegistry {
  const theme = useTheme();
  const latest = useRef(theme);
  useLayoutEffect(() => {
    latest.current = theme;
  }, [theme]);
  return useMemo(() => createAppRegistry(() => latest.current), []);
}
