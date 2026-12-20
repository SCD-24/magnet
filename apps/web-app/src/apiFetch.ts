import type { RenewResult } from './auth';

const HTTP_UNAUTHORIZED = 401;

export interface AuthedFetchConfig {
  getToken: () => string | null;
  renew?: (() => Promise<RenewResult>) | undefined;
}

function withAuth(init: RequestInit, token: string): RequestInit {
  const headers = { ...(init.headers as Record<string, string> | undefined) };
  headers['Authorization'] = `Bearer ${token}`;
  return { ...init, headers };
}

async function resolveToken(config: AuthedFetchConfig): Promise<string | null> {
  const current = config.getToken();
  if (current) return current;
  if (!config.renew) return null;
  if ((await config.renew()) !== 'renewed') return null;
  return config.getToken();
}

async function isStepUp401(res: Response): Promise<boolean> {
  const parsed = (await res
    .clone()
    .json()
    .catch(() => null)) as { code?: unknown } | null;
  return parsed?.code === 'step_up_required';
}

export async function authedFetch(
  config: AuthedFetchConfig,
  url: string,
  init: RequestInit,
): Promise<Response | null> {
  const hadToken = config.getToken() !== null;
  const token = await resolveToken(config);
  if (!token) return null;
  const res = await fetch(url, withAuth(init, token));
  if (res.status !== HTTP_UNAUTHORIZED || !config.renew || !hadToken) return res;
  if (await isStepUp401(res)) return res;
  if ((await config.renew()) !== 'renewed') return res;
  const refreshed = config.getToken();
  return refreshed ? fetch(url, withAuth(init, refreshed)) : res;
}
