# CoreMX mobile

Flutter iOS/Android application displaying the deployed CoreMX portal. Product UI,
branding, platform projects and mail routing live here. The product-independent
Dart contracts live in `../../central/nativemobile` and are consumed directly as a
path dependency. Keep the two source checkouts adjacent, or update the dependency
path explicitly for another checkout layout. Do not copy shared sources here.

This is an opt-in development foundation, not a published or device-qualified app.
No Firebase project, signing identity, deployment or production data is created by
this scaffold. Android/iOS builds and physical passkey/push tests are still needed.

## Local development

Use Flutter 3.50 stable (Dart 3.14) or a compatible newer stable toolchain. The
application lockfile is checked in. Install Android Studio/SDK for Android builds;
iOS builds require macOS, Xcode and a signing team.

```sh
cd mobile
flutter pub get
flutter analyze
flutter test
cp build.example.json build.android.json
# COREMX_ORIGIN is optional: set it only to prefill the account wizard.
flutter run --dart-define-from-file=build.android.json
```

## Account setup and app settings

The first launch opens **Add account**. Enter a server address (HTTPS is added
when omitted) and an optional name such as Work, then continue to that server's
sign-in page. **Finish setup** is enabled only after the server confirms a live
passkey-authenticated session with an assigned mailbox. No password is requested
by the native wizard. Deploy the matching Central/CoreMX portal and server source
first: older servers without `mobile.session` cannot complete this verification.

Later launches reopen the last selected account. The gear opens **App settings**,
with **Servers** and a notification switch for the selected account. Servers lets
you add accounts, switch between them, and remove them. Removal waits for confirmed
server sign-out; if the server is unreachable the profile remains available to
retry. Mail is not deleted. Adding another account returns to its mailbox.

Saved profiles contain only the server origin, name, profile ID and selected ID
in secure storage. This version supports one signed-in account per HTTPS origin:
two users on the same origin would share the system WebView's origin storage, so
duplicate origins are rejected. Different origins keep their existing portal
sessions separate; switching stops the old page's scripts without clearing other
servers' storage. App settings does not reload or replace the mail UI.

`COREMX_ORIGIN` is now an optional wizard prefill, not a fixed server requirement.
The same deployed portal uses its existing passkeys, signed guarded transport and
session revocation checks. No portal auth token or session key is copied into
Dart. The per-account notification preference also uses secure storage; each
profile has its own installation registration ID.
Main-frame navigation stays on the configured HTTPS origin; external links open
outside the app. The JavaScript bridge carries notification registration requests
and status-only replies, not arbitrary API calls or credentials.

## Recent mail offline

The deployed web UI caches mailbox folders and message lists, and downloads the
bodies of up to 50 recent Inbox messages for each mailbox you open. Downloading
does not mark messages as read. Opened messages elsewhere can also be cached.
The cache supplements the server; it does not change server-side encryption.

Cached content uses the shared portal's AES-GCM encrypted IndexedDB storage,
scoped to the server origin, session and company context. Returning users unlock
it through the existing local PIN flow; first-time account setup still needs a
live server. The separate mail cache is limited to 32 MiB and 180 entries per
server origin, and entries expire seven days after being saved. Startup metadata
is retained ahead of bodies when space is limited. Browser/OS eviction can reduce
what is available. The app shell and mail route are saved after a successful
online visit; there is no offline launch before that preparation.

Offline, saved bodies remain readable and a banner identifies downloaded mail.
Messages not downloaded show an explicit reconnect message. Separate attachment
files are not prefetched. Composing, changing mail and attachment downloads still
require connectivity; this version does not queue sends or save offline drafts.
Reconnect validates the session and refreshes cached views. Sign-out/removal
purges the mail cache, and denied access invalidates saved startup snapshots.

Deploy the updated Central utilities/plugins/service worker together with the
CoreMX portal. Run `npm run test:mail-cache`, the Central offline tests and
`npm run test:browser` to exercise the cache; device WebView offline startup and
storage persistence still need qualification.

## Passkey domain associations

Saved servers must have their native passkey domain associations provisioned.
The picker does not bypass this OS requirement or automatically trust new login
domains. The WebAuthn RP/origin on each server must match that server's HTTPS
origin. List all supported origins when preparing a build. Android enables
WebView authentication for the
embedding app, never unrestricted browser mode. A current Android System WebView
and Credential Manager are required; unsupported devices do not gain a password
fallback. iOS uses WKWebView and its webcredentials association.

```sh
python3 scripts/prepare.py --config build.ios.json --apple-team ABCDE12345 \
  --origin https://work.example.com --origin https://personal.example.com \
  --android-fingerprint YOUR_COLON_SEPARATED_SHA256_SIGNING_CERTIFICATE_FINGERPRINT
```

Use actual identifiers/fingerprints. The script writes local
`ios/Flutter/Deployment.xcconfig`, `ios/Runner/Deployment.entitlements` and public
association files under `build/associations/<hostname>/.well-known/`. Serve each
host's files at its own `/.well-known/` paths as JSON, without authentication or
redirects. iOS signing uses the generated explicit domain list. `--origin` is
repeatable; a nonempty `COREMX_ORIGIN` in the JSON file is included as well.
The script does not deploy them. Android's application ID is
`io.coremx.coremx_mobile`; iOS's bundle ID is `io.coremx.coremxMobile`. If changing
those IDs, change the platform project, association file and Firebase app together.
Set the Apple development team in Xcode. Debug uses development APNs and Release
uses production APNs. The Runner target uses the generated entitlements after
preparation, with the checked-in minimal entitlements as its default.

## Notifications

1. Register separate Android and iOS apps in the intended Firebase project, using
   the platform IDs above. Enable the FCM HTTP v1 API and upload the APNs key to
   Firebase for iOS. No Analytics SDK is included.
2. Copy `build.example.json` to ignored `build.android.json` and `build.ios.json`.
   Set `COREMX_PUSH_ENABLED` to true and fill the public Firebase client options
   for each platform. `FIREBASE_APP_ID` is platform-specific. These values are
   passed as explicit FirebaseOptions; no generated firebase_options.dart or
   google-services plugin is needed. Never put a service-account key in the app.
3. Merge `../deploy/mobile-push.example.json` into the separately provisioned
   server configuration, set its project ID and absolute service-account file
   path, and enable it. The file must be readable only by the service identity.
   Its account needs permission to send FCM messages for that project. Recompose
   with the updated Central source and restart through the normal deployment path.
   All servers used with this app must send through the app’s Firebase project;
   independent Firebase projects are not automatically federated.
4. Build/run with the relevant JSON options, complete the account wizard, and
   enable notifications in App settings to grant OS permission. Registration goes
   through the same passkey-authenticated CoreMX API. The switch subtitle reports
   registration state. Disabling it unregisters that account only; it does not
   delete the shared FCM device token or disable alerts for other saved accounts.

The app deliberately uses the Firebase Messaging 17 compatibility registration-
token APIs with the server's FCM HTTP v1 sender. Do not replace getToken with the
new FID-returning onRegistered API without changing the server send API too.

New delivered mail queues notification work in the SAME encrypted transaction as
mailbox changes. Mail held for review does not send a new-mail alert until it is
approved. A restart drains pending work. Each attempt rechecks the live passkey
session, user auth generation, enabled mailbox and current owner. Logout/revocation
stops subsequent dispatch; an already submitted notification cannot be recalled.
Installations expire after 30 days, renewed while the app is in use. Registration
is cached per portal session for one day to avoid a journal write on every poll.

Alerts contain only generic `CoreMX` / `New mail` text, a version, random event ID,
server origin and mailbox/message navigation IDs. Taps match a saved server before
opening any route; a notification cannot add an unknown server. Older notifications
without an origin are accepted only when exactly one account is saved. No sender, subject, body, attachment or login
credential enters FCM/APNs. Taps open the requested message via normal ownership
checks. Foreground receipt requests an authenticated refresh and shows an in-app
notice. Refresh is deferred while composing. Provider acceptance is not proof of
on-device delivery; delivery may be delayed, duplicated or suppressed by OS policy.

## Qualification before distribution

Run shared `dart analyze` / `dart test` in Central's nativemobile package, Flutter
analysis/tests here, and `npm run test:mobile` in CoreMX. Run `python3 mobile/scripts/test_prepare.py` from CoreMX for multi-domain association generation checks. On actual signed iOS and
Android devices verify passkey enrollment/login, session persistence/revocation,
first-run setup, restart restoration, switching/removing multiple servers, permission
denial, foreground/background/terminated notification receipt, token
rotation, notification taps after sign-out and mailbox owner changes. Exercise
keyboard/safe areas, file selection, attachment downloads and external links:
webview platform behaviour is not established by Dart tests. Android release
signing must be configured; the generated development signing configuration is
not a store release identity. Store review and distribution are separate steps.
