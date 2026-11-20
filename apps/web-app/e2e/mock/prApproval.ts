import { PutPrApprovalBody, type PrApprovalSettings } from '@magnet/api-contract/plan-view';
import { STATUS_BAD_REQUEST, STATUS_OK, readBody, sendJson, type Handler } from './http.js';

const PATH = '/v1/gate/pr-approval';

let openPr: PrApprovalSettings['open_pr'] = null;

/** Forgets the saved choice: opening a pull request is unset again. */
export function resetPrApproval(): void {
  openPr = null;
}

/** A merge never has `auto`: the mock leaves it unset. */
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

/**
 * Serves GET and PUT /v1/gate/pr-approval from an in-memory value.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route is this one.
 */
export const handlePrApproval: Handler = (req, res, url) => {
  if (url.pathname !== PATH) return false;
  if (req.method === 'PUT') void put(res, readBody(req));
  else if (req.method === 'GET') sendJson(res, STATUS_OK, current());
  else return false;
  return true;
};
