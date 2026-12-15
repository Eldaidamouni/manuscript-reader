#!/bin/sh
# Make the Mac app icon from icon.svg with macOS's own tools: icon.png (the 1024-pixel master) and icon.icns.
# Run it after changing icon.svg, and commit all three files. The app build uses icon.icns as it is.
set -eu
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
/usr/bin/sips -s format png icon.svg --out icon.png >/dev/null
mkdir "$work/icon.iconset"
for size in 16 32 128 256 512; do
  /usr/bin/sips -z "$size" "$size" icon.png --out "$work/icon.iconset/icon_${size}x${size}.png" >/dev/null
  double=$((size * 2))
  /usr/bin/sips -z "$double" "$double" icon.png --out "$work/icon.iconset/icon_${size}x${size}@2x.png" >/dev/null
done
/usr/bin/iconutil -c icns "$work/icon.iconset" -o icon.icns
echo "Wrote icon.png and icon.icns"
