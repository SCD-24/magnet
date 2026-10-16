export interface FetchResponse {
  status: number;
  arrayBuffer(): Promise<unknown>;
}
export type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<FetchResponse>;
export interface SmokeOptions {
  manifest?: { services: unknown[] };
  targets?: { name: string; url: string }[];
  command?: string;
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
  intervalMs?: number;
  probeTimeoutMs?: number;
  killGraceMs?: number;
  logPath?: string;
  out?: { write(chunk: string | Uint8Array): unknown };
  fetchImpl?: FetchLike;
}
export function runSmoke(options: SmokeOptions): Promise<number>;
