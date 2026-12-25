# shellcheck shell=sh
# Build and install LayerFS from its official GitHub release source into a fresh
# versions/<version> directory, then switch `current`.
#
# The body runs inside the runner's prelude: `set -eu` is
# already active and dep_log / dep_result / dep_switch are provided; do not
# redefine them. Environment: MEMOH_DEP_HOME, MEMOH_DEP_VERSION (empty,
# "latest", or "stable" selects the newest stable GitHub release),
# MEMOH_DEP_OS / _ARCH / _LIBC, MEMOH_DEP_RESULT.
#
# LayerFS 2.0 is released as source-only GitHub tags without separate asset
# checksums, so metadata and commit tarballs are fetched directly from GitHub
# over HTTPS only. Never hard-code the workspace data mount path.

repo="Ephemeral-AI-Lab/layerfs"
releases_url="https://github.com/$repo/releases"
api_base="https://api.github.com/repos/$repo"
codeload_base="https://codeload.github.com/$repo"

case "$MEMOH_DEP_OS/$MEMOH_DEP_ARCH" in
  linux/amd64 | linux/arm64)
    if [ "${MEMOH_DEP_LIBC:-glibc}" != glibc ]; then
      dep_log "LayerFS currently requires glibc on Linux"
      exit 1
    fi
    ;;
  darwin/arm64) ;;
  *)
    dep_log "LayerFS is not available for $MEMOH_DEP_OS/$MEMOH_DEP_ARCH"
    exit 1
    ;;
esac

command -v cargo >/dev/null 2>&1 || {
  dep_log "cargo is not available on PATH; the rust dependency must be present first"
  exit 1
}

fetch() {
  curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 \
    -H 'User-Agent: Memoh-Supermarket' "$@"
}

# A failed replacement must retain the last usable tree. Recover the rename
# left by an interrupted older recipe before any download or staging cleanup.
recover_previous() {
  for saved in "$MEMOH_DEP_HOME/versions/"*.previous-*; do
    [ -d "$saved" ] || continue
    original="${saved%.previous-*}"
    if [ ! -e "$original" ]; then
      mv "$saved" "$original" || return 1
    fi
  done
}
recover_previous

# Publish only after the result has been written successfully. Each fallible
# rename/switch is checked explicitly: set -e alone skips the restoration.
commit_staged() {
  backup="$2.previous-$$"
  if [ -e "$2" ]; then
    mv "$2" "$backup" || return 1
  fi
  if ! mv "$1" "$2"; then
    if [ -e "$backup" ]; then mv "$backup" "$2" || return 1; fi
    return 1
  fi
  if ! dep_switch "$2"; then
    if [ -e "$backup" ]; then
      rm -rf "$2" || return 1
      mv "$backup" "$2" || return 1
    fi
    return 1
  fi
  # Cleanup cannot turn an already committed installation into a failure.
  rm -rf "$backup" || dep_log "Could not remove saved tree $backup"
}

# Resolve the request to one exact release version (strip optional leading "v").
req="${MEMOH_DEP_VERSION:-}"
req="${req#v}"
if [ -z "$req" ] || [ "$req" = latest ] || [ "$req" = stable ]; then
  dep_log "Resolving the latest LayerFS release from $releases_url/latest"
  ver=""
  location=$(fetch -I -o /dev/null -w '%{url_effective}' "$releases_url/latest") || location=""
  case "$location" in
    */releases/tag/*) ver="${location##*/}" ;;
  esac
  if [ -z "$ver" ]; then
    ver=$(fetch -H 'Accept: application/vnd.github+json' "$api_base/releases/latest" \
      | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1) || ver=""
  fi
  ver="${ver#v}"
  if [ -z "$ver" ]; then
    dep_log "could not resolve the latest LayerFS release"
    exit 1
  fi
else
  ver="$req"
fi

# Only an exact release may become a path component or GitHub tag reference.
if ! printf '%s\n' "$ver" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z._-]+)?$'; then
  dep_log "invalid resolved release version"
  exit 1
fi
major="${ver%%.*}"
if [ "$major" -lt 2 ]; then
  dep_log "LayerFS managed builds require release 2.0.0 or newer; requested $ver"
  exit 1
fi

tag="v$ver"
dep_log "Resolving commit SHA for LayerFS $tag"
commit_raw=$(fetch -H 'Accept: application/vnd.github.sha' "$api_base/commits/$tag") || commit_raw=""
commit=$(printf '%s\n' "$commit_raw" | tr -d '[:space:]')
if ! printf '%s\n' "$commit" | grep -Eq '^[0-9a-fA-F]{40}$'; then
  commit=$(printf '%s\n' "$commit_raw" \
    | sed -n 's/.*"sha"[[:space:]]*:[[:space:]]*"\([0-9a-fA-F]\{40\}\)".*/\1/p' | head -n 1)
fi
if ! printf '%s\n' "$commit" | grep -Eq '^[0-9a-fA-F]{40}$'; then
  dep_log "could not resolve commit SHA for LayerFS $tag"
  exit 1
fi

versions="$MEMOH_DEP_HOME/versions"
stage="$versions/.staging-$MEMOH_DEP_ID.$$"
rm -rf "$versions/.staging-$MEMOH_DEP_ID."*
mkdir -p "$stage/src" "$stage/root/bin"

archive="layerfs-$ver.tar.gz"
tarball_url="$codeload_base/tar.gz/$commit"
dep_log "Downloading LayerFS $ver ($commit) source from $tarball_url"
if ! fetch -o "$stage/$archive" "$tarball_url"; then
  dep_log "download of $tarball_url failed"
  rm -rf "$stage"
  exit 1
fi

dep_log "Unpacking $archive"
if ! tar -xzf "$stage/$archive" --strip-components=1 -C "$stage/src"; then
  dep_log "could not unpack $archive"
  rm -rf "$stage"
  exit 1
fi
rm -f "$stage/$archive"

if [ ! -f "$stage/src/Cargo.toml" ] || [ ! -f "$stage/src/Cargo.lock" ]; then
  dep_log "LayerFS $ver source archive is missing Cargo.toml or Cargo.lock"
  rm -rf "$stage"
  exit 1
fi

# Keep any Cargo download cache created by this recipe under the dependency home
# so uninstall cleans it cleanly alongside installed versions.
export CARGO_HOME="$MEMOH_DEP_HOME/cache/cargo"
mkdir -p "$CARGO_HOME"

# When conda's pkg-config from native-build-tools is first on PATH on Linux,
# append standard system multiarch pkgconfig directories so openssl-sys finds
# libssl-dev without modifying host configuration.
if [ "$MEMOH_DEP_OS" = linux ] && command -v pkg-config >/dev/null 2>&1; then
  if ! pkg-config --exists openssl >/dev/null 2>&1; then
    for pcdir in /usr/lib/x86_64-linux-gnu/pkgconfig /usr/lib/aarch64-linux-gnu/pkgconfig /usr/lib64/pkgconfig /usr/lib/pkgconfig /usr/share/pkgconfig; do
      [ -d "$pcdir" ] || continue
      PKG_CONFIG_PATH="${PKG_CONFIG_PATH:+$PKG_CONFIG_PATH:}$pcdir"
    done
    export PKG_CONFIG_PATH
  fi
fi

# Run Cargo from the unpacked workspace root so .cargo/config.toml (required
# for aarch64 crypto cfgs and bundled SQLite flags) is always discovered.
dep_log "Building LayerFS $ver release binaries with Cargo"
if [ "$MEMOH_DEP_OS" = linux ]; then
  if ! (
    cd "$stage/src" && \
    LAYERFS_BUILD_COMMIT="$commit" \
    LAYERFS_BUILD_DIRTY="false" \
    CARGO_TARGET_DIR="$stage/target" \
    cargo build --release --locked \
      -p layerfs-cli -p layerfs-daemon -p layerfs-sandbox \
      --bin layerfs --bin layerfs-daemon --bin layerfs-sandbox-helper \
      --features layerfs-cli/tls
  ); then
    dep_log "cargo build of LayerFS $ver failed"
    rm -rf "$stage"
    exit 1
  fi
  set -- layerfs layerfs-daemon layerfs-sandbox-helper
else
  if ! (
    cd "$stage/src" && \
    LAYERFS_BUILD_COMMIT="$commit" \
    LAYERFS_BUILD_DIRTY="false" \
    CARGO_TARGET_DIR="$stage/target" \
    cargo build --release --locked \
      -p layerfs-cli -p layerfs-daemon \
      --bin layerfs --bin layerfs-daemon \
      --features layerfs-cli/tls
  ); then
    dep_log "cargo build of LayerFS $ver failed"
    rm -rf "$stage"
    exit 1
  fi
  set -- layerfs layerfs-daemon
fi

for bin_name in "$@"; do
  if [ ! -f "$stage/target/release/$bin_name" ]; then
    dep_log "LayerFS $ver built but target/release/$bin_name is missing"
    rm -rf "$stage"
    exit 1
  fi
  cp "$stage/target/release/$bin_name" "$stage/root/bin/$bin_name"
  chmod 755 "$stage/root/bin/$bin_name"
done
rm -rf "$stage/src" "$stage/target"

# Verify the staged tree before anything can become `current`.
for bin_name in "$@"; do
  if [ ! -x "$stage/root/bin/$bin_name" ]; then
    dep_log "LayerFS $ver staged but bin/$bin_name is missing or not executable"
    rm -rf "$stage"
    exit 1
  fi
done
if ! "$stage/root/bin/layerfs" --version </dev/null >/dev/null 2>&1; then
  dep_log "LayerFS $ver built but bin/layerfs does not run on this platform"
  rm -rf "$stage"
  exit 1
fi

dep_result "{\"version\":\"$ver\",\"entrypoints\":{\"layerfs\":\"$MEMOH_DEP_HOME/current/bin/layerfs\"}}"
commit_staged "$stage/root" "$versions/$ver"
rm -rf "$stage" || dep_log "Could not remove staging directory $stage"
