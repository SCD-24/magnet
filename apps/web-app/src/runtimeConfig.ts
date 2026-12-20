export function runtimeConfig(source: object = globalThis): Record<string, string> {
  const raw: unknown = (source as { __MAGNET_CONFIG__?: unknown }).__MAGNET_CONFIG__;
  if (typeof raw !== 'object' || raw === null) return {};
  return Object.fromEntries(
    Object.entries(raw).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== '',
    ),
  );
}
