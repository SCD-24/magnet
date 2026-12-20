import type { Client } from '@connectrpc/connect';
import { isAdminEmail } from '@magnet/service-kit';
import type { UserDirectory } from '@magnet/guard-proto';

export function restoringUserDirectory(
  dir: Client<typeof UserDirectory>,
  restore: () => Promise<void>,
): Client<typeof UserDirectory> {
  return {
    ...dir,
    ensureUser: async (req, opts) => {
      const user = await dir.ensureUser(req, opts);
      if (user.status !== 'suspended') return user;
      if (!isAdminEmail(req.email, req.emailVerified ?? false)) return user;
      await restore();
      return dir.ensureUser(req, opts);
    },
  };
}
