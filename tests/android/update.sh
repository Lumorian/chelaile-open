#!/usr/bin/env bash
# 先运行 apps/android/build.sh，再连接模拟器。使用系统 org.json，测试不联网、不安装应用。
set -euo pipefail
cd "$(dirname "$0")/../../apps/android"
sdk="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-$HOME/android-sdk}}"
tools="$(ls -d "$sdk"/build-tools/* | sort -V | tail -1)"
adb="$sdk/platform-tools/adb"
platform="$sdk/platforms/android-34/android.jar"
out=build/update-test
mkdir -p "$out"
javac --release 11 -encoding UTF-8 -classpath "$platform:build/classes" -d "$out" ../../tests/android/UpdateTest.java
"$tools/d8" --min-api 24 --lib "$platform" --output "$out" @build/classes.txt "$out/org/chelaileopen/app/core/UpdateTest.class"
remote="/data/local/tmp/chelaile-update-$$.dex"
trap '"$adb" shell rm -f "$remote"' EXIT
"$adb" push "$out/classes.dex" "$remote"
"$adb" shell chmod 444 "$remote"
"$adb" shell dalvikvm -cp "$remote" org.chelaileopen.app.core.UpdateTest
