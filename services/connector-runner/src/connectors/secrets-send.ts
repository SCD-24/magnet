import { Code, ConnectError } from '@connectrpc/connect';
import type { Connector } from '../executor.js';
import { sendThroughEgress } from './http.js';

const SEND_ACTION = 'send';
const SEND_METHODS: ReadonlySet<string> = new Set(['GET', 'POST']);

export function createSecretsSendConnector(): Connector {
  return {
    async execute(input) {
      if (input.action !== SEND_ACTION) {
        throw new ConnectError('unsupported secrets action', Code.InvalidArgument);
      }
      if (!SEND_METHODS.has(input.method)) {
        throw new ConnectError('invalid method', Code.InvalidArgument);
      }
      return sendThroughEgress(input, input.requestBody);
    },
  };
}
