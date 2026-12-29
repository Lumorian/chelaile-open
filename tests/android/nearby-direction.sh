#!/usr/bin/env bash
# 先运行 apps/android/build.sh。纯逻辑测试运行在宿主 JVM，仅用 android.jar 提供 Models 依赖。
set -euo pipefail
cd "$(dirname "$0")/../../apps/android"
sdk="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-$HOME/android-sdk}}"
platform="$sdk/platforms/android-34/android.jar"
out=build/nearby-direction-test
mkdir -p "$out"
javac --release 11 -encoding UTF-8 -classpath "$platform:build/classes" -d "$out" \
  ../../tests/android/NearbyDirectionTest.java
java -cp "$out:build/classes:$platform" org.chelaileopen.app.core.NearbyDirectionTest
