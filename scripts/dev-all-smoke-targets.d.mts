export interface HealthTarget {
  name: string;
  url: string;
}
export function healthTargets(manifest: {
  services: { name: string; ports?: { http?: number }; healthPath?: string }[];
}): HealthTarget[];
export interface FetchResponse {
  status: number;
  arrayBuffer(): Promise<unknown>;
}
export type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<FetchResponse>;
export function probeOnce(url: string, timeoutMs: number, fetchImpl?: FetchLike): Promise<number>;
