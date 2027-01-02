# Starlink app

The Flutter app for Windows, macOS, Linux, Android and iOS. All transfer work
happens in the Rust engine (`../crates`), bound with `flutter_rust_bridge` 2.13.

## Run it

Needs Flutter 3.50.4, Rust stable, and:

| Building for | Also needed |
|---|---|
| Windows | Visual Studio with "Desktop development with C++", and [NASM](https://www.nasm.us) on `PATH` |
| Android | Android SDK and NDK, JDK 17 or newer |
| macOS, iOS | Xcode and CocoaPods |
| Linux | `clang cmake ninja-build libgtk-3-dev libayatana-appindicator3-dev libnotify-dev` |

```sh
flutter pub get
flutter run --release                 # on the connected device or this computer
flutter build windows --release       # build/windows/x64/runner/Release
flutter build apk --release           # build/app/outputs/flutter-apk/app-release.apk
```

Installer, MSIX and ZIP for Windows: `pwsh windows/packaging/package.ps1` after
`flutter build windows --release`. It needs Inno Setup 6 and the Windows SDK.

To build in your own relay, set `STARLINK_DEFAULT_RELAY_URL` while building. People
can also enter one in the settings. See [the server kit](../relay/README.md).

## Test it

```sh
flutter analyze
flutter test                          # screens and state, with a fake engine
cargo build --release -p starlink-ffi
flutter test engine_test              # the bindings with the real engine
```

After changing `../crates/starlink-ffi/src/api`, run
`flutter_rust_bridge_codegen generate` here and `cargo fmt --all` in `..`.

## How it is put together

* `lib/core/app_model.dart` holds the state. What a transfer shows and which
  buttons it has come from the engine's state only (`lib/core/phase.dart`).
* `lib/core/desktop_platform.dart` and `mobile_platform.dart` hide the systems.
* Android: `FlutterHost` keeps one engine for the whole process.
  `StarlinkTransferService` runs while files move, so a transfer goes on after
  the app is swiped away. Received files go to `Download/Starlink`.
* Windows: "Send with Starlink" is written to `HKCU\Software\Classes`, so it
  needs no administrator. Turning it off in the settings removes it again.
* Windows state lives in `%LOCALAPPDATA%\Starlink`, also for the Store version.
  `windows/runner/launch_check.cpp` explains a start from inside an archive or
  without its libraries, before anything else is loaded.
* iOS: the share extension copies files into an App Group, where the app picks
  them up when it is opened.

## Before the first store release

* Android needs your own key: [Android builds and their key](../docs/ANDROID_RELEASE.md).
* Windows: [Publishing in the Microsoft Store](../docs/WINDOWS_STORE_PUBLISH.md).
* iOS needs a development team, the App Group `group.app.starlink.starlinkApp`
  and Apple's multicast entitlement for finding nearby devices. Tickets and QR
  codes work without the entitlement.
* iOS gives an app in the background little time. A transfer that is cut off
  goes on from its checkpoint when the app is opened.
* macOS runs without the App Sandbox, for distribution outside the App Store.
