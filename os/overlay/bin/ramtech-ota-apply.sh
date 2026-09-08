#!/usr/bin/env bash
# RAMTECH OTA installer.
#   ramtech-ota-apply.sh <tarball-url> <version> [--sha256-url <url>]
#                                                  install a release
#   ramtech-ota-apply.sh --file <path> <version>   install a tarball already on
#                                                  disk (offline/local update:
#                                                  the admin UI uploads one to
#                                                  $ROOT/ota/ and calls this)
#   ramtech-ota-apply.sh --rollback                return to the previous release
#
# Launched detached (systemd-run --unit=ramtech-ota) by the admin service so it
# survives restarting both the app and the admin itself. Progress is written to
# $ROOT/ota/status.json which the admin UI polls.
#
# Env overrides (used by the WSL sandbox tests): RAMTECH_ROOT, RAMTECH_RESTART_APP,
# RAMTECH_RESTART_ADMIN, RAMTECH_HEALTH_URL, RAMTECH_HEALTH_TIMEOUT.
set -u

ROOT="${RAMTECH_ROOT:-/opt/ramtech}"
STATUS="$ROOT/ota/status.json"
PREV_FILE="$ROOT/ota/previous"
HEALTH_URL="${RAMTECH_HEALTH_URL:-http://127.0.0.1:3000/api/health}"
HEALTH_TIMEOUT="${RAMTECH_HEALTH_TIMEOUT:-90}"
RESTART_APP="${RAMTECH_RESTART_APP:-systemctl restart spotify-tv-jam}"
RESTART_ADMIN="${RAMTECH_RESTART_ADMIN:-systemctl restart ramtech-admin}"

mkdir -p "$ROOT/ota" "$ROOT/releases"

json_escape() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g' | tr '\n' ' '; }
set_status() { # state [version] [error]
  local err="${3:-}"
  printf '{"state":"%s","version":"%s","error":"%s","updatedAt":"%s"}\n' \
    "$1" "${2:-}" "$(json_escape "$err")" "$(date -Is)" > "$STATUS.tmp" && mv "$STATUS.tmp" "$STATUS"
}

flip_current() { # <releases/vX.Y.Z relative target>
  ln -sfn "$1" "$ROOT/current.new" && mv -T "$ROOT/current.new" "$ROOT/current"
}

link_shared() { # <release dir> — point the app at persistent state
  mkdir -p "$ROOT/data/app"
  [ -f "$ROOT/data/.env" ] || touch "$ROOT/data/.env"
  ln -sfn "$ROOT/data/app" "$1/app/.data"
  ln -sfn "$ROOT/data/.env" "$1/app/.env"
}

health_check() {
  local i=0
  while [ "$i" -lt "$HEALTH_TIMEOUT" ]; do
    if curl -fsS -m 3 "$HEALTH_URL" >/dev/null 2>&1; then return 0; fi
    sleep 1; i=$((i+1))
  done
  return 1
}

restart_and_verify() { # returns 0 if app healthy after restart
  $RESTART_APP || true
  set_status verifying "${1:-}"
  health_check
}

finish_success() { # <version-or-label> <release-dir-or-empty>
  # Refresh the out-of-release scripts from the new release (updates the updater).
  if [ -n "${2:-}" ] && [ -d "$2/bin" ]; then
    cp -f "$2"/bin/*.sh "$ROOT/bin/" 2>/dev/null && chmod +x "$ROOT/bin/"*.sh
  fi
  # Prune: keep only current + previous.
  local keep1 keep2 d
  keep1="$(basename "$(readlink -f "$ROOT/current")")"
  keep2="$(basename "${3:-x-none}")"
  for d in "$ROOT/releases"/*/; do
    d="${d%/}"
    case "$(basename "$d")" in "$keep1"|"$keep2") ;; *) rm -rf "$d";; esac
  done
  set_status success "$1"
  # Admin restarts last — it may be replacing itself.
  $RESTART_ADMIN || true
}

# ── Rollback mode ────────────────────────────────────────────
if [ "${1:-}" = "--rollback" ]; then
  PREV="$(cat "$PREV_FILE" 2>/dev/null || true)"
  if [ -z "$PREV" ] || [ ! -d "$ROOT/$PREV" ]; then
    set_status failed "" "No previous release to roll back to."; exit 1
  fi
  CUR_TARGET="$(readlink "$ROOT/current" 2>/dev/null || true)"
  set_status installing "$(basename "$PREV")"
  flip_current "$PREV"
  printf '%s' "${CUR_TARGET}" > "$PREV_FILE"   # allow rolling "forward" again
  if restart_and_verify "$(basename "$PREV")"; then
    finish_success "$(basename "$PREV")" "$ROOT/$PREV" "$CUR_TARGET"
  else
    set_status failed "$(basename "$PREV")" "Rollback target failed its health check."
    exit 1
  fi
  exit 0
fi

# ── Install mode ─────────────────────────────────────────────
# Two sources, one pipeline: a URL to download, or a file already on disk that
# the admin UI received as an upload. Everything after the fetch is identical,
# rollback and health check included.
URL=""; LOCAL_FILE=""
if [ "${1:-}" = "--file" ]; then
  LOCAL_FILE="${2:-}"; VER="${3:-}"; shift 3 2>/dev/null || true
else
  URL="${1:-}"; VER="${2:-}"; shift 2 2>/dev/null || true
fi
SHA_URL=""
while [ $# -gt 0 ]; do
  case "$1" in
    --sha256-url) SHA_URL="${2:-}"; shift 2;;
    *) shift;;
  esac
done
if [ -z "$VER" ] || { [ -z "$URL" ] && [ -z "$LOCAL_FILE" ]; }; then
  set_status failed "" "usage: ramtech-ota-apply.sh <url> <version> [--sha256-url <url>] | --file <path> <version>"; exit 2
fi
if [ -n "$LOCAL_FILE" ] && [ ! -f "$LOCAL_FILE" ]; then
  set_status failed "$VER" "Uploaded package $LOCAL_FILE is gone."; exit 1
fi
# $VER becomes a directory name that this script later rm -rf's, as root. It
# arrives from a GitHub release tag, so it is only as trustworthy as whatever
# repo the device is pointed at: accept a plain vX.Y.Z and nothing else.
case "$VER" in
  v[0-9]*.[0-9]*.[0-9]*|[0-9]*.[0-9]*.[0-9]*) ;;
  *) set_status failed "" "Refusing release tag \"$VER\" — expected a plain vX.Y.Z."; exit 2;;
esac
case "$VER" in
  */*|*..*) set_status failed "" "Refusing release tag \"$VER\" — path separators are not allowed."; exit 2;;
esac
DEST_REL="releases/$VER"
DEST="$ROOT/$DEST_REL"
# A local install can legitimately carry a version that is already on the disk:
# re-installing the running build, or a hand-built tarball that reuses its tag.
# Overwriting releases/$VER in place would rm -rf the files of a release that
# `current` (or the rollback pointer) still points at, so give it its own dir.
if [ -n "$LOCAL_FILE" ] && [ -e "$DEST" ]; then
  DEST_REL="releases/$VER+local-$(date +%Y%m%d-%H%M%S)"
  DEST="$ROOT/$DEST_REL"
fi

TARBALL="$ROOT/ota/download.tar.gz"
if [ -n "$LOCAL_FILE" ]; then
  TARBALL="$LOCAL_FILE"          # uploaded package: already on disk
else
  set_status downloading "$VER"
  if ! curl -fL --retry 3 -m 600 -o "$TARBALL" "$URL"; then
    set_status failed "$VER" "Download failed."; exit 1
  fi
fi

# Verify before unpacking: everything below runs this archive's code as root.
if [ -n "$SHA_URL" ]; then
  set_status verifying "$VER"
  # -L is not optional here. A GitHub release asset URL 302s to
  # objects.githubusercontent.com, and without -L curl writes the empty redirect
  # body and still exits 0 — a 302 is not a failure for -f. So EXPECTED came back
  # blank and EVERY release update died on "Could not fetch the release
  # checksum", with the download itself perfectly fine. The tarball fetch above
  # always had -L; this one didn't, which is why only this step failed.
  EXPECTED="$(curl -fsSL --retry 3 --retry-delay 2 -m 60 "$SHA_URL" 2>/dev/null | awk 'NR==1{print $1}')"
  EXPECTED="$(printf '%s' "$EXPECTED" | tr 'A-F' 'a-f')"
  # An HTML error page or a redirect body would pass a bare -z check and then be
  # reported as a checksum MISMATCH, which points the reader at the wrong
  # problem. Insist on something that is actually a digest.
  if ! printf '%s' "$EXPECTED" | grep -Eq '^[0-9a-f]{64}$'; then
    rm -f "$TARBALL"
    set_status failed "$VER" "Could not fetch the release checksum from $SHA_URL"
    exit 1
  fi
  ACTUAL="$(sha256sum "$TARBALL" | awk '{print $1}' | tr 'A-F' 'a-f')"
  if [ "$EXPECTED" != "$ACTUAL" ]; then
    rm -f "$TARBALL"
    set_status failed "$VER" "Checksum mismatch — refusing to install this download."
    exit 1
  fi
fi

set_status installing "$VER"
rm -rf "$DEST.part" "$DEST"
mkdir -p "$DEST.part"
if ! tar -xzf "$TARBALL" -C "$DEST.part"; then
  rm -rf "$DEST.part"; rm -f "$TARBALL"
  set_status failed "$VER" "Archive extraction failed."; exit 1
fi
rm -f "$TARBALL"
if [ ! -f "$DEST.part/app/server.js" ] || [ ! -f "$DEST.part/admin/server.js" ]; then
  rm -rf "$DEST.part"; set_status failed "$VER" "Archive is missing app/ or admin/."; exit 1
fi
[ -f "$DEST.part/VERSION" ] || printf '%s\n' "$VER" > "$DEST.part/VERSION"
mv -T "$DEST.part" "$DEST"
link_shared "$DEST"

PREV_TARGET="$(readlink "$ROOT/current" 2>/dev/null || true)"
flip_current "$DEST_REL"

if restart_and_verify "$VER"; then
  # Record the rollback pointer only now — if the new release had failed, the
  # old pointer must survive so a later manual rollback still works.
  [ -n "$PREV_TARGET" ] && printf '%s' "$PREV_TARGET" > "$PREV_FILE"
  finish_success "$VER" "$DEST" "${PREV_TARGET:-}"
else
  # Health check failed → automatic rollback.
  if [ -n "$PREV_TARGET" ] && [ -d "$ROOT/$PREV_TARGET" ]; then
    flip_current "$PREV_TARGET"
    $RESTART_APP || true
    if health_check; then
      set_status rolledback "$VER" "New version failed its health check — rolled back to $(basename "$PREV_TARGET")."
    else
      set_status failed "$VER" "New version unhealthy AND rollback unhealthy — manual attention needed."
    fi
  else
    set_status failed "$VER" "New version failed its health check; no previous release to roll back to."
  fi
  exit 1
fi
