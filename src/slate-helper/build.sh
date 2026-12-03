#!/bin/bash
# Builds "Slate Helper.app" (Apple silicon + Intel) and zips it as SlateHelper.zip.
# Runs on macOS with the Xcode command line tools (GitHub's macOS runners have them).
set -euo pipefail
cd "$(dirname "$0")"

VERSION=$(grep -E '^let VERSION' main.swift | sed -E 's/.*"(.*)".*/\1/')
APP="Slate Helper.app"
rm -rf build "$APP" SlateHelper.zip
mkdir -p build

swiftc -O -target arm64-apple-macos12 main.swift -o build/SlateHelper-arm64
swiftc -O -target x86_64-apple-macos12 main.swift -o build/SlateHelper-x86_64
lipo -create build/SlateHelper-arm64 build/SlateHelper-x86_64 -output build/SlateHelper

mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp build/SlateHelper "$APP/Contents/MacOS/SlateHelper"
sed "s/__VERSION__/$VERSION/g" Info.plist > "$APP/Contents/Info.plist"

# Ad-hoc signature so macOS will run it; it isn't notarised, so the first launch
# needs right-click → Open (or System Settings → Privacy & Security → Open Anyway).
codesign --force --deep --sign - "$APP"
codesign --verify --verbose "$APP"

ditto -c -k --keepParent "$APP" SlateHelper.zip
echo "Built Slate Helper $VERSION"
