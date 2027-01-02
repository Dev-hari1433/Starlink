# Android builds and their key

Android installs an update only if it has the same key as the installed version.

| Where it is built | Key |
|---|---|
| Anywhere, without further setup | `app/android/app/dev-release.keystore`, which is in the repository |
| With the four variables below set | Your own key |

The key in the repository is the same on every computer and in CI, so all builds
update each other. It is **public**: anyone can sign with it. It is right for
testing and wrong for everything else, above all Google Play.

## Your own key

```sh
keytool -genkeypair -keystore release.keystore -storetype PKCS12 \
  -alias starlink -keyalg RSA -keysize 4096 -validity 10000
base64 -w0 release.keystore
```

Set these on GitHub under **Settings**, **Secrets and variables**, **Actions**:
`ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and
`ANDROID_KEY_PASSWORD` (for PKCS12 the same as the keystore's). If only some of them
are set, the build stops.

Keep `release.keystore` and its password somewhere safe outside the repository. If
they are lost, installed apps can never be updated again.

Changing the key means removing the app once: Android refuses the update. This is
also true for the change from the builds before version 1.0, which had a random
debug key.

## Builds

```sh
cd app
flutter build apk --release                                   # every processor
flutter build apk --release --split-per-abi --target-platform android-arm64 \
  -P force-version-code-ignoring-abi=true                      # phones since about 2017
flutter build appbundle --release                             # Google Play
tool/android_check.sh build/packages                          # names, keys, versions
```

Without `force-version-code-ignoring-abi`, the arm64 APK would get a higher version
number than the universal one, and could not be replaced by it.
