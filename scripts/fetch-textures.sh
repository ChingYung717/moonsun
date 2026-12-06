#!/usr/bin/env zsh
# Download 8K source maps (Solar System Scope, CC BY 4.0) into assets-src/ (not served),
# then derive the served 4K (default, desktop) and 2K (small screens) maps with macOS `sips`.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/assets-src/textures-8k"
OUT="$ROOT/public/textures"
mkdir -p "$SRC" "$OUT"

cleanup_parts() {
  rm -f "$SRC"/*.part "$OUT"/*.part
}
trap cleanup_parts EXIT INT TERM

is_valid_image() {
  local file="$1"
  [ -s "$file" ] || return 1
  local w
  w="$(sips -g pixelWidth "$file" 2>/dev/null | awk '/pixelWidth:/{print $2}')"
  [[ "$w" == <-> ]] && (( w >= 256 ))
}

download_verified() {
  local url="$1"
  local dest="$2"
  local ua="${3:-}"
  if is_valid_image "$dest"; then
    return 0
  fi
  local part="${dest}.part"
  rm -f "$part"
  if [ -n "$ua" ]; then
    curl -L --fail --retry 2 -A "$ua" -o "$part" "$url"
  else
    curl -L --fail --retry 2 -o "$part" "$url"
  fi
  if ! is_valid_image "$part"; then
    echo "ERROR: downloaded texture failed image verification: $dest" >&2
    rm -f "$part"
    return 1
  fi
  mv -f "$part" "$dest"
}

typeset -A URLS
URLS=(
  earth_day      "https://www.solarsystemscope.com/textures/download/8k_earth_daymap.jpg"
  earth_night    "https://www.solarsystemscope.com/textures/download/8k_earth_nightmap.jpg"
  earth_clouds   "https://www.solarsystemscope.com/textures/download/8k_earth_clouds.jpg"
  moon           "https://www.solarsystemscope.com/textures/download/8k_moon.jpg"
  stars_milkyway "https://www.solarsystemscope.com/textures/download/8k_stars_milky_way.jpg"
)

for name url in ${(kv)URLS}; do
  download_verified "$url" "$SRC/${name}_8k.jpg" "Mozilla/5.0"
  sips -s format jpeg -s formatOptions 88 -Z 4096 "$SRC/${name}_8k.jpg" --out "$OUT/${name}_4k.jpg" >/dev/null
  sips -s format jpeg -s formatOptions 85 -Z 2048 "$SRC/${name}_8k.jpg" --out "$OUT/${name}_2k.jpg" >/dev/null
done

# 2K-only auxiliary maps and the Sun
download_verified "https://raw.githubusercontent.com/mrdoob/three.js/dev/examples/textures/planets/earth_normal_2048.jpg" "$OUT/earth_normal.jpg"
download_verified "https://raw.githubusercontent.com/mrdoob/three.js/dev/examples/textures/planets/earth_specular_2048.jpg" "$OUT/earth_specular.jpg"
download_verified "https://www.solarsystemscope.com/textures/download/2k_sun.jpg" "$OUT/sun.jpg" "Mozilla/5.0"

ls -lh "$OUT"
