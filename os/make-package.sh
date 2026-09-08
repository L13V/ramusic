#!/usr/bin/env bash
# Build the update package a device installs — byte-for-byte the artifact CI
# publishes as ramtech-app-<version>.tar.gz. Use it to hand a build straight to
# a panel through the device manager's "Install from a file", with no release,
# no GitHub and no internet on the device.
#
#   bash os/make-package.sh v1.2.3 [output-dir]
#
# The package ships whatever is in app/node_modules and admin/node_modules, so
# install those first (production deps only, the way CI does it):
#
#   npm ci --omit=dev --prefix app && npm ci --omit=dev --prefix admin
set -eu

VER="${1:-}"
OUT="${2:-$PWD}"
# A device turns this into a directory name, so it takes a plain vX.Y.Z and
# nothing else — fail here rather than at the end of a 200 MB upload.
case "$VER" in
  v[0-9]*.[0-9]*.[0-9]*) ;;
  *) echo "usage: make-package.sh vX.Y.Z [output-dir]" >&2; exit 2;;
esac

REPO="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$OUT"; OUT="$(cd "$OUT" && pwd)"
NAME="ramtech-app-$VER.tar.gz"

for d in app admin; do
  [ -d "$REPO/$d/node_modules" ] ||
    { echo "$d/node_modules is missing — run: npm ci --omit=dev --prefix $d" >&2; exit 1; }
done

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
cp -r "$REPO/app" "$REPO/admin" "$STAGE/"
mkdir -p "$STAGE/bin"
cp "$REPO"/os/overlay/bin/*.sh "$STAGE/bin/"
chmod +x "$STAGE/bin/"*.sh "$STAGE/app/deploy/"*.sh
printf '%s\n' "$VER" > "$STAGE/VERSION"

# Stamp the shipped manifests so anything that reads package.json agrees with
# VERSION. Only the package is stamped — the repo is left alone.
for pkg in "$STAGE/app/package.json" "$STAGE/admin/package.json"; do
  node -e 'const f=process.argv[1],p=require(f);p.version=process.argv[2].replace(/^v/,"");require("fs").writeFileSync(f,JSON.stringify(p,null,2)+"\n")' "$pkg" "$VER"
done

# Never ship local state or secrets — on a dev machine these hold real tokens.
rm -rf "$STAGE/app/.data" "$STAGE/app/.env"

# VERSION goes last: the device reads it back to identify the package, so tar
# has to inflate the whole stream to reach it — which doubles as the integrity
# check on an uploaded file.
tar -czf "$OUT/$NAME" -C "$STAGE" app admin bin VERSION
( cd "$OUT" && sha256sum "$NAME" > "$NAME.sha256" )
echo "$OUT/$NAME"
