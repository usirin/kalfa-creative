#!/bin/sh
set -eu
cd "$(dirname "$0")"
mkdir -p ../dist
xcrun clang -std=gnu11 -fobjc-arc -O2 -Wall -Wextra -Werror \
  -mmacosx-version-min=14.2 -framework Foundation -framework AppKit -framework CoreAudio \
  -Wl,-sectcreate,__TEXT,__info_plist,Info.plist capture.m -o ../dist/kalfa-capture
