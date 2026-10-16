import '@testing-library/jest-dom';
import { configure } from '@testing-library/react';

/** findBy and waitFor budget; the default 1s flakes when the full suite runs alongside cargo test. */
const ASYNC_UTIL_TIMEOUT_MS = 5000;
configure({ asyncUtilTimeout: ASYNC_UTIL_TIMEOUT_MS });
