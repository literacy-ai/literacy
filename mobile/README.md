# Literacy for iPhone and Android

Use a current Literacy server over HTTPS. A phone's localhost is the phone itself. A personal server restricted to loopback on a computer won't be reachable from a phone. Use a shared server with sign-in when connecting over the network.

## Install or update

Look for **Literacy Mobile** in [GitHub Releases](https://github.com/literacy-ai/literacy/releases). If there is no mobile release yet, use a [development build](#run-a-development-build).

- **Android** Install `Literacy-Android.apk`. To update, install the newer APK over the previous release. A development APK uses a different signing key. Sync pending edits before removing a development build.
- **iPhone** Check out the corresponding `mobile-vX.Y.Z` tag and follow the Xcode steps below. The simulator build is for testing only. No signed iPhone download or app store submission is part of this workflow.

## Run a development build

Use Node 22 or later. In the mobile directory, run the following after checking out the project.

```sh
npm ci
npm run sync
```

To suggest an address on first launch, set `LITERACY_MOBILE_SERVER` to an HTTPS origin when running `npm run sync`. The address is included in the build. Never put credentials in it.

- **iOS 17+** Open `ios/App/App.xcodeproj` in Xcode 26 or later. Select App, choose an iPhone simulator and press Run. A personal device also needs a signing team and Developer Mode. Keep personal signing settings out of Git.
- **Android 7+** Use a current Android System WebView with profile support. Open `android` in Android Studio with JDK 21 and Android SDK 36. Select an emulator or device and press Run. From the command line, set `ANDROID_HOME` and run `./gradlew installDebug` in `android`.
- **Local tests** Debug builds accept HTTP on localhost and 127.0.0.1. The iOS Simulator can use the Mac's localhost. For the Android emulator, use `adb reverse tcp:18370 tcp:18370` to reach a test server on port 18370. Remove the reverse mapping after testing.

Enter the server address and tap **Connect**. Complete sign-in in the system browser. The app remembers the last server it could open. To switch, use **Settings → Server address** or **Change server** at sign-in. Sign out first if you want to remove your session from the device.

## What ships in the app

- Capacitor packages the launcher, server selection and browser handoff. Only bundled code has the Capacitor bridge. The server runs in an isolated platform WebView with separate storage per server. Never enable remote navigation on the launcher.
- The server supplies the regular Literacy client, including its editor, updates and access checks. The native shell needs a new build when its code changes. There is no automatic distribution of these development builds.
- Sign-in uses the server's existing OIDC configuration and redirect URI. The app receives a single-use code with a short expiry. The server requires the matching verifier before setting the workspace session cookie.
- The app requires a connection to open a workspace. Pending page-body edits can survive an interruption. They are recovered when the same account reopens the page with edit access. This does not cover uploads, titles or database properties. Let changes sync before leaving or signing out.

## Check a change

The [Mobile builds workflow](../.github/workflows/mobile.yml) checks pull requests that change the app, logo or build workflow. **Actions → Mobile builds** also builds an iOS Simulator app and an Android debug APK without release credentials. In a private repository, the run keeps both as artifacts for one day.

Run `npm test` here for launcher checks. From the repository root run the mobile, server-access and doc-durability Playwright suites against a disposable database. For native builds also check the following on each platform.

1. Reject a wrong server, connect, cancel sign-in, sign in, switch workspaces and reopen the app.
2. Create a note, edit mixed Hebrew and English text near the keyboard, format a block and attach an image.
3. Check the drawer, sheets, back navigation and hardware keyboard in light and dark mode.
4. Background the app with an unsynced edit on a test server. Reopen and verify the result on a second client.

## Enable GitHub releases

1. Restrict the `mobile-release` environment to `main`. Use a dedicated Android release key and back it up privately. Review the certificate subject before publishing, since users can see it.
2. Set environment secrets `ANDROID_KEYSTORE_BASE64` (base64 of the keystore), `ANDROID_KEY_ALIAS`, `ANDROID_STORE_PASSWORD` and `ANDROID_KEY_PASSWORD`. Set `ANDROID_CERT_SHA256` as an environment variable containing the signing certificate’s SHA-256 fingerprint, 64 hex digits without separators.
3. Set the repository variable `MOBILE_RELEASES` to `enabled`. The [release workflow](../.github/RELEASING.md) checks the new version on both platforms. Only the final job receives the Android signing key. It verifies the signed APK and current commit before creating the GitHub release.

The app version follows the mobile tag. Android reserves three digits for the minor version and four for patches. The build fails if a version would overflow. Keep the same signing key so installed copies can update.
