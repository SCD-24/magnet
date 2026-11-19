export function playwrightImage(version: string): string;

export function dockerPlan(options: {
  version: string;
  repoRoot: string;
  uid: number;
  gid: number;
  runtime?: 'docker' | 'podman';
  args?: string[];
}): string[];

export function main(options?: {
  env?: Record<string, string | undefined>;
  argv?: string[];
}): Promise<number>;
