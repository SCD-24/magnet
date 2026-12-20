import { ApiError } from '../api';

const FAILED = 'Something went wrong. Try again.';
const TEXT: Record<string, string> = {
  host_not_exact: 'Enter one exact site, like api.example.com. Wildcards are not allowed.',
  bundle_name_taken: 'You already have a bundle with that name.',
  bundle_name_invalid: 'Give the bundle a name of up to 64 characters.',
  bundle_hosts_invalid: 'A bundle needs at least one site, and at most 200.',
  invalid_body: 'That was not accepted. Check it and try again.',
  hosts_invalid: 'Choose fewer sites and try again.',
  run_ended: 'This run already finished.',
  run_scope_needs_run: 'This task has no run to allow sites for.',
  run_scope_not_enforcing: 'Site approvals are not switched on.',
};

export function gateErrorText(error: unknown): string {
  return (error instanceof ApiError && TEXT[error.reason]) || FAILED;
}

export const STEP_UP_TEXT = "Confirm it's you to turn this on.";
export const VERIFIED_TEXT = 'Verified. You can turn it on now.';

export function needsStepUp(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'step_up_required';
}

export { isUnauthorized } from '../api';
