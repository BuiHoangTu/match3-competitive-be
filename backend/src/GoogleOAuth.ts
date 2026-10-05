import { createHash, randomBytes, timingSafeEqual } from "crypto";
import {
  createRemoteJWKSet,
  jwtVerify,
} from "jose";
import {
  type CompleteAuthorizationResult,
  type GoogleAuthIntent,
  type GoogleAuthStore,
  type GoogleIdentityProfile,
} from "./persistence/GoogleAuthStore";

const STATE_TTL_MS = 10 * 60 * 1000;
const EXCHANGE_CODE_TTL_MS = 60 * 1000;
const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
const GOOGLE_JWKS = createRemoteJWKSet(
  new URL("https://www.googleapis.com/oauth2/v3/certs")
);

export interface GoogleOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  successUrl: string;
}

export interface VerifiedGoogleProfile extends GoogleIdentityProfile {
  nonce: string;
}

export interface GoogleOidcProvider {
  authorizationUrl(params: {
    state: string;
    nonce: string;
    codeChallenge: string;
  }): string;
  exchangeAndVerify(params: {
    code: string;
    codeVerifier: string;
  }): Promise<VerifiedGoogleProfile>;
}

export interface StartedGoogleAuthorization {
  authorizationUrl: string;
  state: string;
  intent: GoogleAuthIntent;
}

export interface CompletedGoogleAuthorization {
  state: string;
  intent: GoogleAuthIntent;
  result:
    | CompleteAuthorizationResult
    | { status: "google_auth_failed" | "google_auth_cancelled" };
  exchangeCode?: string;
}

export function readGoogleOAuthConfig(
  env: NodeJS.ProcessEnv = process.env
): GoogleOAuthConfig | null {
  const clientId = env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = env.GOOGLE_CLIENT_SECRET;
  const redirectUri = env.GOOGLE_REDIRECT_URI?.trim();
  const successUrl = env.GOOGLE_OAUTH_SUCCESS_URL?.trim();
  if (
    !clientId ||
    !clientSecret?.trim() ||
    !redirectUri ||
    !successUrl
  ) {
    return null;
  }

  try {
    const backendCallback = new URL(redirectUri);
    const frontendCallback = new URL(successUrl);
    if (
      !isAllowedCallbackProtocol(backendCallback) ||
      backendCallback.pathname !== "/auth/google/callback" ||
      backendCallback.search ||
      backendCallback.hash ||
      backendCallback.username ||
      backendCallback.password ||
      !isAllowedCallbackProtocol(frontendCallback) ||
      !frontendCallback.pathname.endsWith("/auth/google/callback") ||
      frontendCallback.search ||
      frontendCallback.hash ||
      frontendCallback.username ||
      frontendCallback.password
    ) {
      return null;
    }
  } catch {
    return null;
  }

  return { clientId, clientSecret, redirectUri, successUrl };
}

function isAllowedCallbackProtocol(url: URL): boolean {
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" &&
      (url.hostname === "localhost" ||
        url.hostname === "127.0.0.1" ||
        url.hostname === "[::1]"))
  );
}

export function createGoogleOidcProvider(
  config: GoogleOAuthConfig,
  fetchImpl: typeof fetch = fetch
): GoogleOidcProvider {
  return {
    authorizationUrl({ state, nonce, codeChallenge }) {
      const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      url.search = new URLSearchParams({
        client_id: config.clientId,
        redirect_uri: config.redirectUri,
        response_type: "code",
        scope: "openid email profile",
        state,
        nonce,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
      }).toString();
      return url.toString();
    },
    async exchangeAndVerify({ code, codeVerifier }) {
      const response = await fetchImpl("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: config.clientId,
          client_secret: config.clientSecret,
          redirect_uri: config.redirectUri,
          grant_type: "authorization_code",
          code_verifier: codeVerifier,
        }),
      });
      if (!response.ok) throw new Error("Google authorization code exchange failed");
      const tokenResponse: unknown = await response.json();
      if (
        !tokenResponse ||
        typeof tokenResponse !== "object" ||
        typeof (tokenResponse as { id_token?: unknown }).id_token !== "string"
      ) {
        throw new Error("Google response did not contain an ID token");
      }
      const idToken = (tokenResponse as { id_token: string }).id_token;
      return verifyGoogleIdToken(idToken, config.clientId);
    },
  };
}

export async function verifyGoogleIdToken(
  idToken: string,
  clientId: string,
  options: {
    jwks?: Parameters<typeof jwtVerify>[1];
    now?: number;
  } = {}
): Promise<VerifiedGoogleProfile> {
  const { payload } = await jwtVerify(idToken, options.jwks ?? GOOGLE_JWKS, {
    issuer: GOOGLE_ISSUERS,
    audience: clientId,
    algorithms: ["RS256"],
    clockTolerance: 5,
  });
  if (
    typeof payload.sub !== "string" ||
    payload.sub.length === 0 ||
    typeof payload.exp !== "number" ||
    payload.exp * 1000 <= (options.now ?? Date.now()) ||
    typeof payload.nonce !== "string" ||
    typeof payload.email !== "string" ||
    !payload.email.trim() ||
    payload.email_verified !== true
  ) {
    throw new Error("Google ID token is missing required verified identity claims");
  }
  if (
    Array.isArray(payload.aud) &&
    payload.aud.length > 1 &&
    payload.azp !== clientId
  ) {
    throw new Error("Google ID token authorized party did not match");
  }
  return {
    sub: payload.sub,
    email: payload.email.trim().toLowerCase(),
    name: typeof payload.name === "string" ? payload.name : "",
    picture: typeof payload.picture === "string" ? payload.picture : "",
    nonce: payload.nonce,
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function hashMatches(value: string, expectedHash: string): boolean {
  const actual = Buffer.from(sha256(value), "hex");
  const expected = Buffer.from(expectedHash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function hashSessionToken(token: string): string {
  return sha256(token);
}

export class GoogleOAuthService {
  constructor(
    readonly config: GoogleOAuthConfig,
    private readonly store: GoogleAuthStore,
    private readonly provider: GoogleOidcProvider
  ) {}

  async start(params: {
    intent: GoogleAuthIntent;
    userId?: string;
    sessionToken?: string;
  }): Promise<StartedGoogleAuthorization> {
    const state = randomBytes(32).toString("base64url");
    const nonce = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const codeChallenge = createHash("sha256")
      .update(verifier)
      .digest("base64url");
    const userId = params.intent === "link" ? params.userId : undefined;
    const sessionToken = params.intent === "link" ? params.sessionToken : undefined;
    if (params.intent === "link" && (!userId || !sessionToken)) {
      throw new Error("Link intent requires an authenticated session");
    }
    await this.store.createOAuthState(sha256(state), {
      nonceHash: sha256(nonce),
      codeVerifier: verifier,
      intent: params.intent,
      userId: userId ?? null,
      sessionTokenHash: sessionToken ? hashSessionToken(sessionToken) : null,
      expiresAt: new Date(Date.now() + STATE_TTL_MS),
    });
    return {
      authorizationUrl: this.provider.authorizationUrl({
        state,
        nonce,
        codeChallenge,
      }),
      state,
      intent: params.intent,
    };
  }

  async completeCallback(
    state: string,
    code: string,
    loginCookieState?: string
  ): Promise<CompletedGoogleAuthorization | null> {
    if (!state || state.length > 256 || !code || code.length > 4096) return null;
    const stateRecord = await this.store.consumeOAuthState(sha256(state));
    if (!stateRecord) return null;
    if (
      stateRecord.intent === "login" &&
      (!loginCookieState || !safeEqual(state, loginCookieState))
    ) {
      return null;
    }
    if (
      stateRecord.intent === "link" &&
      (!stateRecord.userId || !stateRecord.sessionTokenHash)
    ) {
      return null;
    }

    let profile: VerifiedGoogleProfile;
    try {
      profile = await this.provider.exchangeAndVerify({
        code,
        codeVerifier: stateRecord.codeVerifier,
      });
    } catch {
      return {
        state,
        intent: stateRecord.intent,
        result: { status: "google_auth_failed" },
      };
    }
    if (!hashMatches(profile.nonce, stateRecord.nonceHash)) {
      return {
        state,
        intent: stateRecord.intent,
        result: { status: "google_auth_failed" },
      };
    }
    const exchangeCode = randomBytes(32).toString("base64url");
    const result = await this.store.completeAuthorization({
      profile,
      intent: stateRecord.intent,
      userId: stateRecord.userId,
      sessionTokenHash: stateRecord.sessionTokenHash,
      exchangeCodeHash: sha256(exchangeCode),
      exchangeCodeExpiresAt: new Date(Date.now() + EXCHANGE_CODE_TTL_MS),
    });
    return {
      state,
      intent: stateRecord.intent,
      result,
      ...(result.status === "ok" ? { exchangeCode } : {}),
    };
  }

  async cancelCallback(
    state: string,
    loginCookieState?: string
  ): Promise<CompletedGoogleAuthorization | null> {
    if (!state || state.length > 256) return null;
    const stateRecord = await this.store.consumeOAuthState(sha256(state));
    if (
      !stateRecord ||
      (stateRecord.intent === "login" &&
        (!loginCookieState || !safeEqual(state, loginCookieState))) ||
      (stateRecord.intent === "link" &&
        (!stateRecord.userId || !stateRecord.sessionTokenHash))
    ) {
      return null;
    }
    return {
      state,
      intent: stateRecord.intent,
      result: { status: "google_auth_cancelled" },
    };
  }

  findExchangeCode(codeHash: string) {
    return this.store.findExchangeCode(codeHash);
  }

  consumeExchangeCode(params: {
    codeHash: string;
    intent: GoogleAuthIntent;
    userId: string;
    sessionTokenHash: string | null;
  }) {
    return this.store.consumeExchangeCode(params);
  }
}

function safeEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return (
    leftBytes.length === rightBytes.length &&
    timingSafeEqual(leftBytes, rightBytes)
  );
}
