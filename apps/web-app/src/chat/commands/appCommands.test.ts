import type { Theme } from '@magnet/api-contract';
import { appCommands, createThemeCommand, SIGN_OUT_FAILED_TEXT } from './appCommands';
import { chatContext, lastCard, run } from './commandContext-harness';

describe('/settings and /keys', () => {
  it('opens the Account settings', async () => {
    const ctx = chatContext();
    await run(appCommands, 'settings', ctx);
    expect(ctx.openSettings).toHaveBeenCalledWith({ tab: 'account' });
  });

  it('lists the shortcuts', async () => {
    const ctx = chatContext();
    await run(appCommands, 'keys', ctx);
    expect(lastCard(ctx).items?.map((item) => item.label)).toEqual([
      'Ctrl+K',
      'Ctrl+Shift+I',
      'Ctrl+N',
      'Enter',
      'Shift+Enter',
      'Ctrl+Enter',
    ]);
  });
});

describe('/theme', () => {
  function theme(current: Theme = 'auto') {
    const setTheme = jest.fn();
    return { setTheme, commands: [createThemeCommand(() => ({ theme: current, setTheme }))] };
  }

  it.each([
    ['light', 'light'],
    ['Dark', 'dark'],
    ['system', 'auto'],
  ])('sets %s', async (raw, stored) => {
    const { setTheme, commands } = theme();
    await run(commands, 'theme', chatContext(), { raw });
    expect(setTheme).toHaveBeenCalledWith(stored);
  });

  it('shows the current theme and offers the choices', async () => {
    const { setTheme, commands } = theme();
    const ctx = chatContext();
    await run(commands, 'theme', ctx);
    expect(lastCard(ctx).title).toBe('Theme: system');
    lastCard(ctx).actions?.[1]?.run();
    expect(setTheme).toHaveBeenCalledWith('dark');
  });

  it('refuses an unknown theme', async () => {
    const { setTheme, commands } = theme();
    const ctx = chatContext();
    await run(commands, 'theme', ctx, { raw: 'pink' });
    expect(setTheme).not.toHaveBeenCalled();
    expect(lastCard(ctx).tone).toBe('error');
  });
});

describe('/logout', () => {
  it('signs out only after confirming', async () => {
    const ctx = chatContext();
    await run(appCommands, 'logout', ctx);
    expect(ctx.navigation.signOut).not.toHaveBeenCalled();
    lastCard(ctx).actions?.[0]?.run();
    expect(ctx.navigation.signOut).toHaveBeenCalledTimes(1);
  });

  it('reports a failed sign out', async () => {
    const ctx = chatContext();
    ctx.navigation.signOut.mockRejectedValue(new Error('offline'));
    await run(appCommands, 'logout', ctx);
    lastCard(ctx).actions?.[0]?.run();
    await Promise.resolve();
    await Promise.resolve();
    expect(lastCard(ctx)).toEqual({ title: SIGN_OUT_FAILED_TEXT, tone: 'error' });
  });
});
