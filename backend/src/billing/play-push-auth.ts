/**
 * Authenticated Pub/Sub push for Play RTDN.
 * An empty audience or service account fails closed. The bearer token is a
 * Google-signed OIDC token whose email must be the push subscription account.
 */
import { OAuth2Client } from 'google-auth-library';
import type { AppConfig } from '../config.js';

export type PlayPushIdentity = {
  email?: string;
  email_verified?: boolean;
};

export async function authorizePlayPush(input: {
  authorization: string | undefined;
  audience: string | null;
  serviceAccount: string | null;
  verifyIdToken: (token: string, audience: string) => Promise<PlayPushIdentity | null>;
}): Promise<boolean> {
  if (!input.audience || !input.serviceAccount) return false;
  const header = input.authorization ?? '';
  const match = /^Bearer\s+(\S+)$/.exec(header);
  if (!match?.[1]) return false;
  const identity = await input.verifyIdToken(match[1], input.audience).catch(() => null);
  if (!identity?.email_verified || !identity.email) return false;
  return identity.email === input.serviceAccount;
}

export function createPlayPushAuthorizer(
  config: AppConfig,
): (authorization: string | undefined) => Promise<boolean> {
  const client = new OAuth2Client();
  return (authorization) => authorizePlayPush({
    authorization,
    audience: config.playRtdnAudience,
    serviceAccount: config.playRtdnPushServiceAccount,
    verifyIdToken: async (token, audience) => {
      const ticket = await client.verifyIdToken({ idToken: token, audience });
      const payload = ticket.getPayload();
      return { email: payload?.email, email_verified: payload?.email_verified };
    },
  });
}
