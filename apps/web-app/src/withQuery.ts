/**
 * Appends the defined params to a URL as a query string.
 * @param base - URL without a query.
 * @param params - query values; undefined ones are skipped.
 * @returns the URL with its query.
 */
export function withQuery(base: string, params: object): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) query.set(key, String(value));
  }
  const text = query.toString();
  return text ? `${base}?${text}` : base;
}
