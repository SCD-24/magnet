import type { ReactNode } from 'react';
import { strayFileDrop } from './chat/strayFileDrop';
import { ThemeProvider } from './theme/ThemeProvider';
import type { PreferencesApi } from './theme/preferencesApi';

export function ThemedMain(props: { api?: PreferencesApi; ready: boolean; children: ReactNode }) {
  const { api, ready, children } = props;
  const main = (
    <main className="app" {...strayFileDrop}>
      {children}
    </main>
  );
  if (!api) return main;
  return (
    <ThemeProvider api={api} ready={ready}>
      {main}
    </ThemeProvider>
  );
}
