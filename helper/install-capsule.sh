#!/bin/bash
# deskward capsule installer.
#
# Prefers an ad-hoc signed prebuilt universal binary from a GitHub Release and verifies
# it against SHA256SUMS.txt. When the download is unavailable, or when --local is
# given (development), it builds the same source with the local Swift toolchain
# and ad-hoc signs it.
#
# Everything is written under the deskward data directory only:
#   ~/Library/Application Support/deskward/DeskwardCapsule
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
DATA_DIR="${DESKWARD_HOME:-$HOME/Library/Application Support/deskward}"
TARGET="$DATA_DIR/DeskwardCapsule"
REPO="${DESKWARD_REPO:-jchen0102/deskward}"
LOCAL_ONLY=0
FORCE=0

for argument in "$@"; do
  case "$argument" in
    --local) LOCAL_ONLY=1 ;;
    --force) FORCE=1 ;;
    -h|--help)
      echo "usage: install-capsule.sh [--local] [--force]"
      echo "  --local   always compile with the local Swift toolchain"
      echo "  --force   reinstall even when the binary already exists"
      exit 0
      ;;
    *) ;;
  esac
done

if [ -z "${DESKWARD_VERSION:-}" ]; then
  if command -v node >/dev/null 2>&1; then
    DESKWARD_VERSION="$(node -p "require('$ROOT/package.json').version" 2>/dev/null || true)"
  fi
fi
DESKWARD_VERSION="${DESKWARD_VERSION:-0.1.0}"

if [ -x "$TARGET" ] && [ "$FORCE" -eq 0 ] && [ "$LOCAL_ONLY" -eq 0 ]; then
  echo "deskward: capsule already installed at $TARGET"
  exit 0
fi

mkdir -p "$DATA_DIR"
chmod 700 "$DATA_DIR"
BUILD_DIR="$(mktemp -d "${TMPDIR:-/tmp}/deskward-capsule.XXXXXX")"
trap 'rm -rf "$BUILD_DIR"' EXIT

download_release() {
  local url="https://github.com/$REPO/releases/download/v$DESKWARD_VERSION/DeskwardCapsule"
  local sums="https://github.com/$REPO/releases/download/v$DESKWARD_VERSION/SHA256SUMS.txt"
  local binary="$BUILD_DIR/DeskwardCapsule"
  local checksums="$BUILD_DIR/SHA256SUMS.txt"
  echo "deskward: trying prebuilt capsule v$DESKWARD_VERSION" >&2
  curl -fsSL --max-time 45 --retry 1 -o "$binary" "$url" || return 1
  curl -fsSL --max-time 20 --retry 1 -o "$checksums" "$sums" || return 1
  local expected
  expected="$(awk '$2 == "DeskwardCapsule" || $2 == "*DeskwardCapsule" { print $1; exit }' "$checksums")"
  if [ -z "$expected" ]; then
    echo "deskward: release checksum missing for DeskwardCapsule" >&2
    return 1
  fi
  local actual
  actual="$(shasum -a 256 "$binary" | awk '{ print $1 }')"
  if [ "$expected" != "$actual" ]; then
    echo "deskward: release checksum mismatch" >&2
    return 1
  fi
  if ! codesign --verify --strict "$binary" >/dev/null 2>&1; then
    echo "deskward: prebuilt capsule signature did not verify" >&2
    return 1
  fi
  mv "$binary" "$TARGET"
}

build_locally() {
  command -v swiftc >/dev/null 2>&1 || {
    echo "deskward: swiftc not found and no prebuilt capsule available" >&2
    return 1
  }
  local arch binary
  arch="$(uname -m)"
  binary="$BUILD_DIR/DeskwardCapsule"
  echo "deskward: building capsule with the local Swift toolchain ($arch)" >&2
  mkdir -p "$BUILD_DIR/modulecache"
  swiftc -swift-version 5 -O \
    -module-cache-path "$BUILD_DIR/modulecache" \
    -target "$arch-apple-macos13.0" \
    "$HERE/DeskwardCapsule.swift" \
    -o "$binary"
  codesign --force --sign - "$binary" >/dev/null 2>&1 || true
  mv "$binary" "$TARGET"
}

installed=0
if [ "$LOCAL_ONLY" -eq 0 ] && [ "${DESKWARD_CAPSULE_LOCAL:-0}" != "1" ]; then
  if download_release; then
    installed=1
  else
    echo "deskward: prebuilt capsule unavailable, falling back to a local build" >&2
  fi
fi
if [ "$installed" -eq 0 ]; then
  build_locally
fi

chmod 755 "$TARGET"
if ! codesign --verify --strict "$TARGET" >/dev/null 2>&1; then
  echo "deskward: installed capsule signature check failed" >&2
  exit 1
fi
echo "deskward: capsule installed at $TARGET"
