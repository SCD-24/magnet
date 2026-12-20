import { z } from 'zod';
import { send, type ApiConfig } from './api';

export interface ErasureStatus {
  state: string;
  graceUntil: string | null;
}

const ErasureBody = z.object({ state: z.string(), grace_until: z.string().nullable() });

export interface AccountErasureApi {
  getStatus(): Promise<ErasureStatus>;
  cancel(): Promise<void>;
}

export function accountErasureApi(config: ApiConfig): AccountErasureApi {
  const url = `${config.apiUrl}/v1/account/erasure`;
  return {
    getStatus: async () => {
      const body = ErasureBody.parse(await send<unknown>(config, url));
      return { state: body.state, graceUntil: body.grace_until };
    },
    cancel: async () => {
      await send<unknown>(config, url, undefined, 'DELETE');
    },
  };
}
