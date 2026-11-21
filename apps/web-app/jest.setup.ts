import { TextEncoder } from 'node:util';
import '@testing-library/jest-dom';
import { configure } from '@testing-library/react';

/** findBy and waitFor budget; the default 1s flakes when the full suite runs alongside cargo test. */
const ASYNC_UTIL_TIMEOUT_MS = 5000;
configure({ asyncUtilTimeout: ASYNC_UTIL_TIMEOUT_MS });

// Settings pages live in the address (/settings/<page>); start each test back at the chat.
afterEach(() => {
  if (typeof window !== 'undefined') window.history.replaceState(null, '', '/');
});

// jsdom has no TextEncoder; the contract's standards document size check needs one.
if (typeof globalThis.TextEncoder === 'undefined') {
  Object.assign(globalThis, { TextEncoder });
}
