export type AuthenticatedIdentity = {
  /** JWT `sub` (or opaque-dev marker). Never a client-supplied userId. */
  subject: string;
  /** Rate-limit / concurrency key. Never the raw token. */
  identityKey: string;
  /** Verified Firebase `firebase.sign_in_provider`; absent when the token has none. */
  signInProvider?: string;
};

export type AuthResult =
  | { ok: true; identity: AuthenticatedIdentity }
  | { ok: false };

export type AuthenticationService = {
  authenticate(
    authorizationHeader: unknown,
    requestIp?: string,
  ): Promise<AuthResult>;
};
