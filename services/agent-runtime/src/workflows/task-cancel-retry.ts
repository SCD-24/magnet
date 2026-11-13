/*
 * Backoff of the cancel-record activity's unbounded retry. Its own module so the Temporal test
 * harness can swap in tiny intervals: the test server does not skip time across retry backoff.
 */

/** First wait before retrying a failed cancel record. */
export const CANCEL_RECORD_INITIAL_INTERVAL = '1s';

/** Longest wait between cancel record retries: the cap the backoff grows to. */
export const CANCEL_RECORD_MAXIMUM_INTERVAL = '1m';
