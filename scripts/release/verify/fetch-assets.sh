#!/usr/bin/env bash
# Release path verification: download what the platform scripts need (docs/releasing.md,
# "Release path verification"). Uses GH_TOKEN (contents: read).
#
#   REPO=owner/repo FROM_TAG=vX.Y.Z TO_VERSION=X.Y.Z fetch-assets.sh <linux|windows> <dir>
#
# <dir> gets the old installer + SHA256SUMS (FROM_TAG), and the new release's manifest and body
# (release-notes.md). Fails unless TO_VERSION is the repository's Latest release, because Latest is
# what the installed app updates to.
set -euo pipefail

platform="${1:?linux|windows}"
dir="${2:?download dir}"
[[ "${REPO:?}" =~ ^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$ ]] || { echo "::error::bad REPO '$REPO'"; exit 2; }
[[ "${FROM_TAG:?}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "::error::bad from_tag '$FROM_TAG' (want vX.Y.Z)"; exit 2; }
[[ "${TO_VERSION:?}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "::error::bad to_version '$TO_VERSION' (want X.Y.Z)"; exit 2; }
case "$platform" in
  linux) installer=Muskeg-Hub-x86_64.AppImage; manifest=latest-linux.yml ;;
  windows) installer=Muskeg-Hub-x64.exe; manifest=latest.yml ;;
  *) echo "::error::platform must be linux or windows"; exit 2 ;;
esac
to_tag="v$TO_VERSION"

latest=$(gh api "repos/$REPO/releases/latest" --jq .tag_name)
echo "Latest release of $REPO: $latest"
if [ "$latest" != "$to_tag" ]; then
  echo "::error::$REPO's Latest release is $latest, not $to_tag: the installed app would update to $latest"
  exit 1
fi
if [ "$FROM_TAG" = "$to_tag" ]; then echo "::error::from_tag equals to_version"; exit 2; fi

mkdir -p "$dir"
gh release download "$FROM_TAG" --repo "$REPO" --dir "$dir" --pattern "$installer" --pattern SHA256SUMS
gh release download "$to_tag" --repo "$REPO" --dir "$dir" --pattern "$manifest"
gh release view "$to_tag" --repo "$REPO" --json body --jq .body > "$dir/release-notes.md"
ls -l "$dir"
