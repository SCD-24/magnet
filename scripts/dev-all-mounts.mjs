import path from 'node:path';
import { interpolate } from './dev-all-env.mjs';

const VOLUME_SPEC = /^(.+?):(\/[^:]*)(?::[^:]*)?$/;
const BIND_SOURCE = /^[./$]/;

export function restUnder(value, mountPath) {
  if (value === mountPath) return '';
  const prefix = mountPath.endsWith('/') ? mountPath : `${mountPath}/`;
  return value.startsWith(prefix) ? value.slice(prefix.length) : undefined;
}

export function bindMountHostPath(value, svc, ctx) {
  for (const spec of svc.compose?.volumes ?? []) {
    const match = VOLUME_SPEC.exec(spec);
    if (match === null || !BIND_SOURCE.test(match[1])) continue;
    const [, source, mountPath] = match;
    const rest = restUnder(value, mountPath);
    if (rest === undefined) continue;
    const hostDir = path.resolve(ctx.composeDir, interpolate(source, ctx.dotenv));
    return path.join(hostDir, rest);
  }
  return undefined;
}
