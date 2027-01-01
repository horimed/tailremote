#!/usr/bin/env sh
set -eu

android_dir="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
build_dir="$android_dir/build/jvm-tests"
rm -rf "$build_dir"
mkdir -p "$build_dir"

javac -encoding UTF-8 --add-modules jdk.httpserver -d "$build_dir" \
  "$android_dir/app/src/main/java/com/tailremote/viewer/ViewerConfig.java" \
  "$android_dir/app/src/main/java/com/tailremote/viewer/ConnectWatchPolicy.java" \
  "$android_dir/app/src/main/java/com/tailremote/viewer/TransferUtils.java" \
  "$android_dir/app/src/main/java/com/tailremote/viewer/AssetSource.java" \
  "$android_dir/app/src/main/java/com/tailremote/viewer/ProxyServer.java" \
  "$android_dir/tests/java/ViewerConfigTest.java" \
  "$android_dir/tests/java/ConnectWatchPolicyTest.java" \
  "$android_dir/tests/java/TransferUtilsTest.java" \
  "$android_dir/tests/java/ProxyServerTest.java"

for test_class in ViewerConfigTest ConnectWatchPolicyTest TransferUtilsTest ProxyServerTest; do
  java --add-modules jdk.httpserver -cp "$build_dir" "$test_class"
done
