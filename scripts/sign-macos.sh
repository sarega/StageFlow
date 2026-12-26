#!/usr/bin/env bash
set -euo pipefail

APP_PATH="${1:-src-tauri/target/release/bundle/macos/StageFlow.app}"
IDENTITY="${APPLE_SIGNING_IDENTITY:--}"

if [ ! -d "$APP_PATH" ]; then
  echo "Error: Application bundle not found at: $APP_PATH" >&2
  exit 1
fi

echo "==> Signing macOS bundle: $APP_PATH (identity: $IDENTITY)"

if [ "$IDENTITY" = "-" ]; then
  # Local ad-hoc signing (seals bundle resources & nested components without requiring a Developer ID cert)
  codesign --force --deep --sign - --timestamp=none "$APP_PATH"
else
  # Developer ID signing with hardened runtime & secure timestamp
  codesign --force --deep --options runtime --timestamp --sign "$IDENTITY" "$APP_PATH"
fi

echo "==> Verifying code signature..."
codesign --verify --deep --strict --verbose=2 "$APP_PATH"

echo "==> Signature details:"
codesign -dv --verbose=4 "$APP_PATH" 2>&1 | sed -n '1,20p'

echo "==> Done: $APP_PATH signed and verified."
