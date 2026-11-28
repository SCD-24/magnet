/**
 * The account cap Platform API sends with every EnsureUser and DecideAccount call. It comes only
 * from the verified signed lease, through the resolver the lease module registers; with none
 * registered the cap is 1. Nothing here reads a cap from the database.
 */

/** Resolves the verified account cap (the verified lease's max_accounts, else 1). */
export type AccountCapResolver = () => Promise<number>;

let resolver: AccountCapResolver | undefined;

/**
 * Register the resolver {@link currentAccountCap} asks; `undefined` removes it.
 * @param fn - the verified-lease cap resolver.
 */
export function setAccountCapResolver(fn: AccountCapResolver | undefined): void {
  resolver = fn;
}

/**
 * The account cap to send to the registry now.
 * @returns the registered resolver's answer, or 1 when none is registered.
 */
export function currentAccountCap(): Promise<number> {
  return resolver === undefined ? Promise.resolve(1) : resolver();
}
