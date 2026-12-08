/**
 * The `secrets` send connector (#45): one GET, or POST with a JSON body, to the host of one of the
 * agent's secrets. The egress proxy attaches the secret (the execution token names its handle), so
 * neither this service nor the agent ever holds the value.
 */
import { Code, ConnectError } from '@connectrpc/connect';
import type { Connector } from '../executor.js';
import { sendThroughEgress } from './http.js';

/** The only action of the `secrets` tool that the Guard dispatches here. */
const SEND_ACTION = 'send';
/** Methods the execution token of a send may be signed for. */
const SEND_METHODS: ReadonlySet<string> = new Set(['GET', 'POST']);

/**
 * Create the `secrets` send connector. It sends exactly the signed destination with the signed
 * method; a POST carries the Guard's signed request body (the canonical JSON of the model's body),
 * never the raw model arguments, which name the secret and would leak them upstream.
 * @returns a connector whose result is `{status, body}` (body is the host's untrusted text).
 */
export function createSecretsSendConnector(): Connector {
  return {
    async execute(input) {
      if (input.action !== SEND_ACTION) {
        throw new ConnectError('unsupported secrets action', Code.InvalidArgument);
      }
      // The executor already parses the method; checked again because this send carries a secret.
      if (!SEND_METHODS.has(input.method)) {
        throw new ConnectError('invalid method', Code.InvalidArgument);
      }
      return sendThroughEgress(input, input.requestBody);
    },
  };
}
