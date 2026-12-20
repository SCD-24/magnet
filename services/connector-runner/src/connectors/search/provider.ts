export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface SearchProvider {
  id: string;
  host: string;
  buildUrl(destination: string, query: string, count: number): string;
  parse(body: string): SearchResult[];
}
