/**
 * Restore a listed administrator who signs in suspended. The cap keeps listed admins first only
 * when their verified email is stored, and EnsureUser stores it on that same sign-in (0251), so an
 * admin suspended before the database knew the email (an upgrade) is restored here: the verified
 * cap is applied again with the current MAGNET_ADMIN_EMAILS, then EnsureUser is asked afresh and
 * its answer is the one the gate sees. The re-apply clears this process's user cache, so no stale
 * answer is served afterwards. An admin who is still beyond the cap (more listed admins than the
 * cap allows) stays suspended.
 */
import type { Client } from '@connectrpc/connect';
import { isAdminEmail } from '@magnet/service-kit';
import type { UserDirectory } from '@magnet/guard-proto';

/**
 * Wrap the UserDirectory client so EnsureUser re-applies the cap for a suspended listed admin.
 * @param dir - the UserDirectory client.
 * @param restore - applies the verified cap and the current admin list, then clears the cache.
 */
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
