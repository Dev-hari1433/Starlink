#!/usr/bin/env bash
# Collects the Android builds and checks that any of them can update any other:
# same application, same key, same version. Usage: tool/android_check.sh <output dir>
set -euo pipefail
out=$1
built=build/app/outputs
tools=$(find "${ANDROID_HOME:?}/build-tools" -mindepth 1 -maxdepth 1 | sort -V | tail -1)
mkdir -p "$out"
cp "$built/flutter-apk/app-release.apk" "$out/starlink-android-universal.apk"
cp "$built/flutter-apk/app-arm64-v8a-release.apk" "$out/starlink-android-arm64.apk"
cp "$built/bundle/release/app-release.aab" "$out/starlink-android.aab"

identity() {
  "$tools/aapt2" dump badging "$1" | grep -oE "^package: name='[^']*' versionCode='[^']*'"
  "$tools/apksigner" verify --print-certs "$1" | grep -i 'certificate SHA-256'
}
universal=$(identity "$out/starlink-android-universal.apk")
arm64=$(identity "$out/starlink-android-arm64.apk")
printf '%s\n' "$universal"
if [[ $universal != "$arm64" ]]; then
  printf 'the APKs cannot update each other:\n%s\n' "$arm64"
  exit 1
fi
digest=$(grep -oiE '[0-9a-f]{64}' <<< "$universal" | head -1)
bundle=$(keytool -printcert -jarfile "$out/starlink-android.aab" | sed -n 's/.*SHA256: //p' | tr -d ': ' | head -1)
if [[ ${digest,,} != "${bundle,,}" ]]; then
  echo "the bundle has another key: $bundle"
  exit 1
fi
mapfile -t libraries < <(unzip -Z1 "$out/starlink-android-arm64.apk" 'lib/*' | cut -d/ -f2 | sort -u)
if [[ ${libraries[*]} != arm64-v8a ]]; then
  echo "unexpected processors in the arm64 APK: ${libraries[*]}"
  exit 1
fi
(cd "$out" && sha256sum ./* && ls -l)
