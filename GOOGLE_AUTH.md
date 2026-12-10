# Google Authentication

Status: **backend exchange implemented; server-side credentials require setup** (see below).

## What's in this repo

- `be/backend/src/GoogleTokenExchange.ts` — verifies Google id_tokens (via
  `google-auth-library`) and maps claims to app identities
  (`userId = "google:<Google sub>"`, `displayName`, `avatarUrl`).
- `POST /auth/google` (`be/backend/src/matchmakingHttp.ts`) — exchange
  endpoint: `POST { idToken }` → `201 { sessionToken, userId, displayName,
  expiresAt }`, the same app-session shape `/auth/login` returns. Users are
  upserted in `users` with `provider = 'google.com'`. Errors: `400
  BAD_ID_TOKEN` (missing idToken), `401 GOOGLE_AUTH_FAILED` (bad token),
  `503 GOOGLE_AUTH_DISABLED` (not configured). Rate-limited with the same
  `/auth/*` limiter (5/min per IP).
- `fe/lib/services/local_auth_service.dart` → `signInWithGoogle()` — Flutter
  flow: `getGoogleCredential()` (google_sign_in SDK) → `POST /auth/google` →
  signs in with the returned backend session.

## What you must set up by hand

1. **Google Cloud Console — create an OAuth client ID.**
   - Go to https://console.cloud.google.com/apis/credentials → "Create
     OAuth client ID".
   - Application type: pick the platforms the app needs:
     - **Web** (required for Flutter Web): redirect URIs —
       `https://match3.duckdns.org/` (replace with the real host).
     - **Android**: add the SHA-256 signing certificate fingerprint of the
       app.
     - **iOS**: add the app's bundle ID and download
       `GoogleService-Info.plist`.
   - Google's Google Sign-In web client ID is auto-provisioned; the Android
     and iOS app IDs come from the AndroidManifest / app delegate.
   - Scopes requested by the Flutter client: `email`, `profile` (no Google
     account email is stored server-side — only name + avatar; see
     `be/backend/migrations/001_users.sql`).
2. **Backend env var.** Add `GOOGLE_CLIENT_ID=<client-id>.apps.googleusercontent.com`
   to the backend environment (e.g. `be/.env.example` or the systemd unit).
   If Android/iOS use platform-specific client ids, set
   `GOOGLE_CLIENT_IDS=<web-id>,<android-id>,<ios-id>` instead (a
   comma-separated audience list; `GOOGLE_CLIENT_ID` is always included).
   The backend verifies id_tokens against these audiences.
3. **Flutter Web:** if deploying via `flutter build web`, confirm the web
   client ID reaches the app (the plugin's default Google Web client works;
   see the `google_sign_in` plugin docs if you need a custom
   `GOOGLE_SIGN_IN_WEB_CLIENT_ID`).
4. **Smoke test:** run the server with the client ids set, tap
   "Sign in with Google" in the app, and confirm sign-in works. When no
   client id is configured, the button's sign-in returns
   `503 GOOGLE_AUTH_DISABLED` and the app shows
   `LocalAuthGoogleDisabled` in a snackbar.

## Testing notes

- Unit tests: `cd be && npm --prefix backend run test` (via
  `docker compose -f docker-compose.test.yml ...` per repo conventions).
- Flutter tests: `cd fe && flutter test test/services/local_auth_service_test.dart
  test/services/sso/google_sign_in_test.dart`.

## Mobile setup (Android & iOS — deferred for later)

When you are ready to enable Google Sign-In on Android and iOS:

1. **Android OAuth Client ID** (Google Cloud Console → Credentials → Create OAuth client ID → **Android**):
   - **Package name** (`applicationId` in `fe/android/app/build.gradle`): `com.example.shell`
   - **SHA-256 signing certificate fingerprint**:
     ```bash
     keytool -list -v -keystore ~/.android/debug.keystore \
       -alias androiddebugkey -storepass android -keypass android
     ```
     (For release builds, also add your release/Play App Signing SHA-256.)
2. **iOS OAuth Client ID** (Google Cloud Console → Credentials → Create OAuth client ID → **iOS**):
   - **Bundle ID** (`PRODUCT_BUNDLE_IDENTIFIER` in `fe/ios/Runner.xcodeproj/project.pbxproj`): `com.example.shell`
   - Download `GoogleService-Info.plist` and add it to `fe/ios/Runner/` (and configure the reversed client ID URL scheme in `Info.plist`).
3. **Backend environment**:
   - Add the new platform client IDs to `GOOGLE_CLIENT_IDS` (comma-separated) alongside the Web client ID:
     ```env
     GOOGLE_CLIENT_ID=<web-client-id>.apps.googleusercontent.com
     GOOGLE_CLIENT_IDS=<web-client-id>,<android-client-id>,<ios-client-id>
     ```

## Related decisions

- App sessions remain backend-issued (HS256 JWT via `LocalSessionSigner`);
  Google is only an identity provider. This keeps wall-clock-verification
  local and preserves the session-revocation story.
- No email is persisted — matches the data-minimisation policy in
  `be/backend/migrations/001_users.sql` (AR-6).
