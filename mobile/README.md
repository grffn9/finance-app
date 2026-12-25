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

The Android app needs Android 8.0 or newer, and the iOS app iOS 16 or newer. The Capacitor CLI
(`npx cap ...`) needs Node 24 or newer.

On first launch, enter the self-hosted server's full URL and your member credentials. The app
remembers the URL and bearer session, and **Log out** clears the session. A blank URL works
when the web bundle is served from the same origin as the API. The Android debug APK supports
HTTP for local development. Use HTTPS for access across an untrusted network.
The Android app's data is left out of Google backup and phone-to-phone transfer, so enter the URL and
log in again on a new phone or after reinstalling.
The app can't connect to a server behind Cloudflare Access ([docs/hosting.md](../docs/hosting.md)); use the phone's browser for that.

## Set up the Android SDK

Use an installed JDK 21 and the free Android SDK command-line tools. Download the archive for
your OS and extract it so `bin/`, `lib/`, and `source.properties` are directly inside
`<sdk>/cmdline-tools/latest/`. [Android SDK downloads](https://developer.android.com/studio#command-line-tools-only)

Set the paths for the current shell. Replace the example paths with the locations on your machine.

**Windows (PowerShell)**

```powershell
$env:JAVA_HOME = 'C:\path\to\jdk-21'
$env:ANDROID_HOME = 'C:\path\to\android-sdk'
$env:Path = "$env:JAVA_HOME\bin;$env:ANDROID_HOME\cmdline-tools\latest\bin;$env:ANDROID_HOME\platform-tools;$env:ANDROID_HOME\emulator;$env:Path"
java -version
```

If the SDK batch scripts fail on parentheses in the JDK path, use its short path where Windows
provides one.

```powershell
$env:JAVA_HOME = (New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:JAVA_HOME).ShortPath
```

**macOS or Linux**

```sh
export JAVA_HOME="$(/usr/libexec/java_home -v 21)" # macOS
# On Linux, use: export JAVA_HOME=/path/to/jdk-21
export ANDROID_HOME="$HOME/android-sdk"
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$PATH"
java -version
```

Install the SDK packages and create an Android Virtual Device (AVD). The example uses an
x86-64 system image. Use `arm64-v8a` in both commands on an ARM64 host. Answer `no` if asked
whether to create a custom hardware profile.

```sh
sdkmanager --licenses
sdkmanager "platform-tools" "emulator" "platforms;android-37" "build-tools;35.0.0" "system-images;android-35;google_apis;x86_64"
avdmanager create avd --name finance-api35 --package "system-images;android-35;google_apis;x86_64" --device pixel_6
```

On Windows, use `sdkmanager.bat` and `avdmanager.bat` if the shell requires the extension.

## Build and install the debug APK

From the repo root, run the build with the SDK and JDK environment above.

```sh
npm ci
npm --prefix mobile ci
cd mobile
npm run android:apk
```

The script builds the dashboard, syncs it to Capacitor, and runs `assembleDebug` through
the Gradle wrapper. Gradle reports `BUILD SUCCESSFUL` and writes
`mobile/android/app/build/outputs/apk/debug/app-debug.apk`.

If Gradle on Windows reports that it could not move a temporary workspace to its immutable
cache location, stop the current Gradle daemon and retry in the same PowerShell session.
This runs Gradle with a single worker and disables the reusable daemon and filesystem watching.

```powershell
node scripts/gradle.mjs --stop
$env:GRADLE_OPTS = '-Dorg.gradle.daemon=false -Dorg.gradle.vfs.watch=false -Dorg.gradle.workers.max=1'
npm run android:apk
```

Start the AVD with `emulator -avd finance-api35`. Once Android reaches its home screen,
run these commands from `mobile/` in another shell with the same SDK environment.

```sh
adb devices
adb -e install -r android/app/build/outputs/apk/debug/app-debug.apk
adb -e shell am start -n app.household.finance/.MainActivity
```

## Log in to a local server

On the host, follow the [local server setup](../README.md#running-it-locally) in a separate
terminal. For a throwaway test, use a fresh SQLite file such as `file:./emulator-test.db`,
fresh local keys, and a test username and password set through `ADMIN_USERNAME` and
`ADMIN_PASSWORD`. Keep the server bound to `127.0.0.1` and leave the Plaid credentials
blank. After running `npm run db:push` and `npm run dev`, confirm the host's
`http://127.0.0.1:3000/health` returns `{"ok":true}`.

In the emulator, open **Household Finance**, enter `http://10.0.2.2:3000` in **Server URL**,
and log in with the test credentials to open **Home**. Android maps `10.0.2.2` to the
host loopback interface. If you selected a different host port, use it in both URLs.
Use HTTPS for servers accessed over an untrusted network. [Android Emulator networking](https://developer.android.com/studio/run/emulator-networking)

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
