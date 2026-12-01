import tlds from './routine-grant-tlds.json' with { type: 'json' };

/**
 * The top-level domains of the IANA root zone (Version 2026120100, 1435 entries, Last Updated Tue Dec  1 07:07:01 2026 UTC;
 * https://data.iana.org/TLD/tlds-alpha-by-domain.txt), lowercase, punycode for the internationalised ones.
 * A routine grant names a public host, so its last label must be one of these: `postgres.default`,
 * `minio.magnet-system` or `foo.test` name a thing inside a network, not on the internet. To refresh:
 * download the file above, lowercase it, drop the `#` line. A TLD added later is refused until then.
 */
const TLDS: readonly string[] = tlds;

// One name per element, so a line break can never split a name.
export const IANA_TLDS: ReadonlySet<string> = new Set(TLDS);
