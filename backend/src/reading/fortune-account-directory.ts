/**
 * Server-side Firebase Auth creation time.
 * The ID token does not carry it. A missing project, token, or permission
 * returns null so the caller fails closed and does not grant legacy access.
 * This process does not assume the runtime service account already has
 * firebaseauth.users.get.
 */

export interface FortuneAccountDirectory {
  createdAtMs(uid: string): Promise<number | null>;
}

export const unavailableFortuneAccounts: FortuneAccountDirectory = {
  async createdAtMs() {
    return null;
  },
};

type TokenSource = () => Promise<string | null>;

export class IdentityToolkitAccountDirectory implements FortuneAccountDirectory {
  constructor(
    private readonly projectId: string,
    private readonly fetchImpl: typeof fetch,
    private readonly accessToken: TokenSource,
  ) {}

  async createdAtMs(uid: string): Promise<number | null> {
    const localId = uid.trim();
    if (!localId || !this.projectId.trim()) return null;
    try {
      const token = (await this.accessToken())?.trim() ?? '';
      if (!token) return null;
      const response = await this.fetchImpl(
        `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(this.projectId)}/accounts:lookup`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ localId: [localId] }),
        },
      );
      if (!response.ok) return null;
      const body = await response.json() as {
        users?: { localId?: string; createdAt?: string }[];
      };
      const user = body.users?.find((item) => item.localId === localId);
      const created = Number(user?.createdAt);
      return Number.isFinite(created) && created > 0 ? created : null;
    } catch {
      return null;
    }
  }
}

/** Lazy ADC token. Constructing this does not contact Google. */
export function identityToolkitDirectory(projectId: string): FortuneAccountDirectory {
  let auth: import('google-auth-library').GoogleAuth | null = null;
  return new IdentityToolkitAccountDirectory(projectId, fetch, async () => {
    const { GoogleAuth } = await import('google-auth-library');
    auth ??= new GoogleAuth({
      scopes: ['https://www.googleapis.com/auth/identitytoolkit'],
    });
    const client = await auth.getClient();
    const token = await client.getAccessToken();
    return typeof token === 'string' ? token : token?.token ?? null;
  });
}
