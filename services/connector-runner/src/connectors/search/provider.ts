/** One normalised search hit. */
export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

/** A pluggable web-search backend. The API key is injected by egress, never by the connector. */
export interface SearchProvider {
  id: string;
  /** Host the signed destination must have. */
  host: string;
  /** Build the request URL from the signed destination. */
  buildUrl(destination: string, query: string, count: number): string;
  /** Parse the provider's JSON response body into results. */
  parse(body: string): SearchResult[];
}
