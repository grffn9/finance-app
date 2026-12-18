# Mobile (Capacitor)

Wraps the React dashboard (`web/`) in a native shell. `capacitor.config.ts` points `webDir` at
`../dist/web`, the output of `npm run web:build`. Generated native projects live in `android/`
and `ios/`; machine-specific build output is ignored by `mobile/.gitignore`. No store
publishing or paid developer account is needed.

## Setup

```sh
npm ci                  # repo root
npm --prefix mobile ci  # or `npm install` in mobile/
npm run web:build       # builds dist/web
cd mobile && npx cap sync
```

Re-run `npm run web:build` and `npx cap sync` after any change under `web/`.

On first launch, enter the self-hosted server's full URL and your member credentials. The app remembers the URL and bearer session, and **Log out** clears the session. A blank URL works when the web bundle is served from the same origin as the API. Android and iOS allow a plain HTTP server on a local network for development; use HTTPS for access across an untrusted network.

## Build the debug APK (Android)

Requires JDK 21 and the Android SDK (Android Studio, or command-line tools with `ANDROID_HOME` set).

```sh
cd mobile
npm run android:apk     # web build, cap sync android, gradlew assembleDebug
```

The APK is `mobile/android/app/build/outputs/apk/debug/app-debug.apk`. Install it with
`adb install -r <apk>` or copy it to the phone and allow installs from unknown sources.
`npm run open:android` opens the project in Android Studio. The script runs the Gradle wrapper
with `sh ./gradlew` on macOS/Linux and `gradlew.bat` on Windows, so it works on every OS.

## Open and sideload on iOS (macOS only)

Requires Xcode and CocoaPods.

```sh
cd mobile
npx cap sync ios        # installs pods
npm run open:ios        # opens ios/App/App.xcworkspace in Xcode
```

In Xcode select the `App` target, then Signing & Capabilities: tick "Automatically manage
signing" and pick your free personal Apple ID team (change the bundle identifier if it is
taken). Plug in the iPhone (enable Developer Mode), choose it as the run destination and press
Run. Trust the developer profile on the phone under Settings > General > VPN & Device
Management. Free-account installs expire after 7 days; re-run to refresh.
