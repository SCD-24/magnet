import { FOLLOW_UP_DAYS_DEFAULT } from '@magnet/api-contract/plan';
import {
  PutDevUserSettingsBody,
  PutPrApprovalBody,
  type DevUserSettings,
  type PrApprovalSettings,
} from '@magnet/api-contract/plan-view';
import { STATUS_BAD_REQUEST, STATUS_OK, readBody, sendJson, type Handler } from './http.js';

const PATH = '/v1/gate/pr-approval';
const DEV_PATH = '/v1/me/dev-settings';
const STATUS_UNPROCESSABLE = 422;
const DEFAULT_DEV: DevUserSettings = { follow_up: true, follow_up_days: FOLLOW_UP_DAYS_DEFAULT };

let openPr: PrApprovalSettings['open_pr'] = null;
let devSettings: DevUserSettings = { ...DEFAULT_DEV };

export function resetPrApproval(): void {
  openPr = null;
}

export function resetDevSettings(): void {
  devSettings = { ...DEFAULT_DEV };
}

function current(): PrApprovalSettings {
  return { open_pr: openPr, merge_pr: null };
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

async function put(res: Parameters<Handler>[1], raw: Promise<string>): Promise<void> {
  const parsed = PutPrApprovalBody.safeParse(parseJson(await raw));
  if (!parsed.success) {
    sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_argument', message: 'invalid' });
    return;
  }
  if (parsed.data.open_pr !== undefined) openPr = parsed.data.open_pr;
  sendJson(res, STATUS_OK, current());
}

export const handlePrApproval: Handler = (req, res, url) => {
  if (url.pathname !== PATH) return false;
  if (req.method === 'PUT') void put(res, readBody(req));
  else if (req.method === 'GET') sendJson(res, STATUS_OK, current());
  else return false;
  return true;
};

async function putDev(res: Parameters<Handler>[1], raw: Promise<string>): Promise<void> {
  const parsed = PutDevUserSettingsBody.safeParse(parseJson(await raw));
  if (!parsed.success) {
    sendJson(res, STATUS_UNPROCESSABLE, { code: 'invalid_body' });
    return;
  }
  devSettings = { ...devSettings, ...parsed.data };
  sendJson(res, STATUS_OK, devSettings);
}

export const handleDevSettings: Handler = (req, res, url) => {
  if (url.pathname !== DEV_PATH) return false;
  if (req.method === 'PUT') void putDev(res, readBody(req));
  else if (req.method === 'GET') sendJson(res, STATUS_OK, devSettings);
  else return false;
  return true;
};
