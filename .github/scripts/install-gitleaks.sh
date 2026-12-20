#!/usr/bin/env bash
set -euo pipefail
version=8.24.3
destination="${1:-$PWD/.gstack/security/bin}"
mkdir -p "$destination"
destination=$(cd "$destination" && pwd)
# Release archive hashes pinned with the tool version.
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) platform=darwin_arm64; checksum=b90f13bb8c90ab72083d9b0c842e39dafb82c0e5c3f872f407366b7a58909013 ;;
  Darwin-x86_64) platform=darwin_x64; checksum=41c44ae8ad1d6eef57d4526ad0fd67d8129eee9a856f55c2b3b9395fd3d9ec0f ;;
  Linux-x86_64) platform=linux_x64; checksum=9991e0b2903da4c8f6122b5c3186448b927a5da4deef1fe45271c3793f4ee29c ;;
  Linux-aarch64) platform=linux_arm64; checksum=5f2edbe1f49f7b920f9e06e90759947d3c5dfc16f752fb93aaafc17e9d14cf07 ;;
  *) echo 'Unsupported gitleaks platform' >&2; exit 2 ;;
esac
scratch=$(mktemp -d "$destination/download.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
curl -fsSL "https://github.com/gitleaks/gitleaks/releases/download/v${version}/gitleaks_${version}_${platform}.tar.gz" -o "$scratch/gitleaks.tar.gz"
(cd "$scratch" && printf '%s  gitleaks.tar.gz\n' "$checksum" | shasum -a 256 -c -)
tar -xzf "$scratch/gitleaks.tar.gz" -C "$destination" gitleaks
"$destination/gitleaks" version
if [[ -n "${GITHUB_PATH:-}" ]]; then printf '%s\n' "$destination" >> "$GITHUB_PATH"; fi
