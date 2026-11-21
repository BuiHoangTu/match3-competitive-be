/**
 * GoogleTokenExchange — Google id_token → app identity.
 *
 * The Flutter client obtains Google's id_token via the google_sign_in SDK
 * and POSTs it to POST /auth/google. This module verifies the token's
 * signature against Google's public keys (google-auth-library), maps the
 * claims to an app user identity, and lets the HTTP layer sign the normal
 * backend app session token — Google is only an identity provider here;
 * app sessions stay backend-issued (see ops/v1-launch-checklist.md).
 *
 * Identity mapping (provider = "google.com", see migration 001 / UserStore):
 *   userId      = "google:" + JWT sub   (Google account id; stable forever)
 *   displayName = JWT "name" claim      (may be empty)
 *   avatarUrl   = JWT "picture" claim   (may be empty)
 *
 * No email is stored — data-minimisation (AR-6).
 */

import { OAuth2Client, type LoginTicket } from "google-auth-library";
import { GOOGLE_AUTH_DISABLED, GOOGLE_AUTH_FAILED } from "./constants";

// ─── Error ────────────────────────────────────────────────────────────────────

export type GoogleAuthErrorCode =
  | typeof GOOGLE_AUTH_DISABLED
  | typeof GOOGLE_AUTH_FAILED;

export class GoogleAuthError extends Error {
  constructor(
    public readonly code: GoogleAuthErrorCode,
    message: string
  ) {
    super(message);
    this.name = "GoogleAuthError";
  }
}

// ─── Claims → identity mapping (pure, exported for tests) ─────────────────────

/** Claims pulled out of a verified Google id_token. */
export interface GoogleTokenClaims {
  /** Google account id (JWT `sub`). */
  sub: string;
  /** Display name from the Google profile (JWT `name`). Optional. */
  name?: string;
  /** Profile avatar URL (JWT `picture`). Optional. */
  picture?: string;
}

/** App identity derived from a verified Google id_token. */
export interface GoogleUserIdentity {
  /** App account id, e.g. "google:115580581536666809292". */
  userId: string;
  displayName: string;
  avatarUrl: string;
}

export function googleUserIdentity(claims: GoogleTokenClaims): GoogleUserIdentity {
  if (!claims.sub) {
    throw new GoogleAuthError(GOOGLE_AUTH_FAILED, "id_token is missing the 'sub' claim");
  }
  return {
    userId: `google:${claims.sub}`,
    displayName: claims.name ?? "",
    avatarUrl: claims.picture ?? "",
  };
}

// ─── Verifier (pluggable, mirrors AuthMiddleware test hooks) ──────────────────

export interface GoogleIdTokenVerifier {
  verifyIdToken(idToken: string): Promise<GoogleTokenClaims>;
}

/**
 * Verifier backed by google-auth-library. Accepts a list of valid audiences:
 * the primary client id plus optional platform-specific ids.
 */
export class RealGoogleIdTokenVerifier implements GoogleIdTokenVerifier {
  constructor(private readonly audiences: string[]) {}

  async verifyIdToken(idToken: string): Promise<GoogleTokenClaims> {
    const client = new OAuth2Client();
    const loginTicket: LoginTicket = await client.verifyIdToken({
      idToken,
      audience: this.audiences,
    });
    return loginTicket.getPayload() ?? { sub: "" };
  }
}

// ─── Exchange ─────────────────────────────────────────────────────────────────

export class GoogleTokenExchange {
  constructor(private readonly verifier: GoogleIdTokenVerifier) {}

  /**
   * Verify the id_token and return the app user identity.
   *
   * @throws {GoogleAuthError} with GOOGLE_AUTH_FAILED when the token is
   *   missing the `sub` claim or cannot be verified.
   */
  async exchange(idToken: string): Promise<GoogleUserIdentity> {
    let claims: GoogleTokenClaims;
    try {
      claims = await this.verifier.verifyIdToken(idToken);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new GoogleAuthError(GOOGLE_AUTH_FAILED, `Google id_token is not valid: ${message}`);
    }
    return googleUserIdentity(claims);
  }
}

/**
 * Valid audiences from the environment: `GOOGLE_CLIENT_IDS` (comma-separated)
 * or `GOOGLE_CLIENT_ID`. Platforms with distinct client ids (Android, iOS)
 * go into GOOGLE_CLIENT_IDS. Returns an empty list when unset.
 */
export function googleVerifyAudiences(env: NodeJS.ProcessEnv = process.env): string[] {
  const list = (env.GOOGLE_CLIENT_IDS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const primary = (env.GOOGLE_CLIENT_ID ?? "").trim();
  if (primary && !list.includes(primary)) list.unshift(primary);
  return list;
}

/**
 * Build the real exchange from the environment. Returns null when no client
 * id is configured — the endpoint then answers GOOGLE_AUTH_DISABLED.
 */
export function createGoogleTokenExchange(
  env: NodeJS.ProcessEnv = process.env
): GoogleTokenExchange | null {
  const audiences = googleVerifyAudiences(env);
  if (audiences.length === 0) return null;
  return new GoogleTokenExchange(new RealGoogleIdTokenVerifier(audiences));
}
