export interface PinParts {
  provider: string;
  model: string;
}

export function pinParts(value: string): PinParts {
  if (value === '') return { provider: '', model: '' };
  const [provider, model] = JSON.parse(value) as [string, string];
  return { provider, model };
}

export function isIncomplete(value: string): boolean {
  return value !== '' && pinParts(value).model === '';
}

export function changeProvider(provider: string, value: string, saved: string): string {
  if (provider === '') return '';
  if (provider === pinParts(value).provider) return value;
  if (provider === pinParts(saved).provider) return saved;
  return JSON.stringify([provider, '']);
}
