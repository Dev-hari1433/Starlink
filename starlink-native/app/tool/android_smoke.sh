#!/usr/bin/env bash
# Runs on a started emulator: the app test, then the release APK with a share
# from another app. Usage: tool/android_smoke.sh <release.apk> <screenshot dir>
set -euo pipefail
apk=$1 shots=$2
app=app.starlink.starlink_app
mkdir -p "$shots"

alive() {
  adb shell pidof "$app" >/dev/null && return
  echo "the app is not running after: $1"
  adb logcat -d | grep -iE "AndroidRuntime|DEBUG|starlink|flutter" | tail -80
  exit 1
}

adb logcat -c
flutter test integration_test -d emulator-5554 --no-dds || {
  adb logcat -d | grep -iE "AndroidRuntime|DEBUG  |starlink|flutter" | tail -80
  exit 1
}

adb uninstall "$app" || true
adb install -g "$apk"
adb shell am start -W -n "$app/.MainActivity"
sleep 15
alive "the first start"
adb exec-out screencap -p > "$shots/start.png"

adb shell "am start -W -a android.intent.action.SEND -t text/plain \
  --es android.intent.extra.TEXT 'see_you_at_8' -n $app/.MainActivity"
sleep 5
alive "a share"
adb exec-out screencap -p > "$shots/share.png"
adb shell dumpsys package "$app" | grep -E "versionName|StarlinkTransferService" || true
