/**
 * v13 — deletes the Firebase Authentication user of a web deletion request
 * (in the app the client deletes its own user after the server accepts).
 * Uses the Identity Toolkit admin endpoint with the service's own
 * credentials (needs `firebaseauth.users.delete` on the Cloud Run service
 * account). An already-missing user counts as deleted; every other failure
 * throws so the request is never reported as completed.
 */
import { GoogleAuth } from 'google-auth-library';
import type { AppConfig } from '../config.js';
import { firebaseAuthDeletionProjectFor } from '../cloud-target-clients.js';

export interface FirebaseAuthUserDeleter {
  deleteUser(uid: string): Promise<void>;
}

export class IdentityToolkitUserDeleter implements FirebaseAuthUserDeleter {
  private readonly auth = new GoogleAuth({
    scopes: ['https://www.googleapis.com/auth/cloud-platform'],
  });

  constructor(private readonly projectId: string) {}

  async deleteUser(uid: string): Promise<void> {
    const client = await this.auth.getClient();
    const res = await client.request({
      url: `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(this.projectId)}/accounts:delete`,
      method: 'POST',
      data: { localId: uid },
      validateStatus: () => true,
    });
    if (res.status >= 200 && res.status < 300) return;
    const message = (res.data as { error?: { message?: unknown } } | undefined)?.error?.message;
    if (res.status === 400 && typeof message === 'string' && message.startsWith('USER_NOT_FOUND')) return;
    throw new Error(`firebase_auth_delete_failed_${res.status}`);
  }
}

export class FailClosedUserDeleter implements FirebaseAuthUserDeleter {
  async deleteUser(): Promise<void> {
    throw new Error('firebase_auth_delete_unavailable');
  }
}

/**
 * WP4 (D-198, PO D-147): a real Auth user may be deleted ONLY when the WP2
 * gate registered a PRODUCTION target in this process. Play QA shares the
 * Firebase project with production → always refused (no test-UID
 * exception); local / emulator / no registration → refused. A refused
 * deleter never builds a GoogleAuth client and never calls Identity Toolkit;
 * the web deletion route then answers 503 before any Firestore deletion.
 */
export function createFirebaseAuthUserDeleter(
  config: Pick<AppConfig, 'firebaseProjectId' | 'firestoreDatabaseId' | 'playQaService'>,
): FirebaseAuthUserDeleter {
  if (!config.firebaseProjectId) return new FailClosedUserDeleter();
  try {
    return new IdentityToolkitUserDeleter(firebaseAuthDeletionProjectFor(config));
  } catch {
    return new FailClosedUserDeleter();
  }
}
