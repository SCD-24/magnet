import { ApiError, describeApiError } from '../../api';

export function failureText(error: unknown, fallback: string): string {
  if (error instanceof ApiError && error.code !== 'unknown') return describeApiError(error);
  return fallback;
}
