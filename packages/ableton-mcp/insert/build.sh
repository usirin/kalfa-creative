#!/bin/sh
set -eu
cd "$(dirname "$0")"
mkdir -p ../dist
compile() {
  xcrun clang++ -std=c++17 -O2 -Wall -Wextra -Werror -fvisibility=hidden \
    -framework AudioToolbox -framework CoreFoundation "$@"
}
bundle() {
  target="../dist/$1.component/Contents"
  shift
  mkdir -p "$target/MacOS"
  if [ "$#" -eq 0 ]; then
    cp Info.plist "$target/Info.plist"
  else
    sed 's/Kalfa Tap/Kalfa Test Tap/g; s/com.kalfa.tap/com.kalfa.testtap/g; s/KTap/KTst/g' \
      Info.plist > "$target/Info.plist"
  fi
  plutil -lint "$target/Info.plist"
  compile -bundle "$@" tap.cpp stream.cpp -o "$target/MacOS/KalfaTap"
  codesign --force --sign - "$target/.."
}
bundle 'Kalfa Tap'
bundle 'Kalfa Test Tap' -DKALFA_TEST_HOST
compile -DKALFA_TEST_HOST host-test.cpp -o ../dist/kalfa-tap-host
../dist/kalfa-tap-host
