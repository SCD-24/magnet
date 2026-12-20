export type AccountCapResolver = () => Promise<number>;

let resolver: AccountCapResolver | undefined;

export function setAccountCapResolver(fn: AccountCapResolver | undefined): void {
  resolver = fn;
}

export function currentAccountCap(): Promise<number> {
  return resolver === undefined ? Promise.resolve(1) : resolver();
}
