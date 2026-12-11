#!/bin/sh
# Builds eve.app from the Eve product: the binary, an Info.plist with the Bluetooth usage string
# macOS asks for before a charm can be set up (and LSUIElement: it lives in the menu bar, with no Dock icon),
# and an ad-hoc signature. Output: mac/.build/eve.app
set -eu
cd "$(dirname "$0")/.."
swift build -c release --product Eve
app=.build/eve.app
rm -rf "$app"
mkdir -p "$app/Contents/MacOS"
cp "$(swift build -c release --show-bin-path)/Eve" "$app/Contents/MacOS/eve"
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>eve</string>
  <key>CFBundleDisplayName</key><string>eve</string>
  <key>CFBundleIdentifier</key><string>bot.eve.mac</string>
  <key>CFBundleExecutable</key><string>eve</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>LSUIElement</key><true/>
  <key>NSBluetoothAlwaysUsageDescription</key><string>eve sets up your charm over Bluetooth: its Wi-Fi and your hub's address.</string>
</dict>
</plist>
PLIST
codesign --force --sign - "$app"
echo "$app"
