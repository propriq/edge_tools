#!/usr/bin/env bash
# Repacks a Tauri-built Linux AppImage in place with Edge Tools' host-first
# AppRun entrypoint so modern Wayland/Arch/Ubuntu/Fedora hosts use their native
# GTK3 + WebKitGTK 4.1 + IME stack while older/minimal hosts automatically fall
# back to the bundled runtime.
#
# Usage:
#   bash desktop/scripts/patch-linux-appimage.sh <path-to.AppImage>

set -euo pipefail
umask 022

if [ "$#" -ne 1 ]; then
  echo "Usage: $0 <path-to.AppImage>" >&2
  exit 1
fi

appimage_path="$(readlink -f "$1")"
if [ ! -f "$appimage_path" ]; then
  echo "Error: AppImage not found: $appimage_path" >&2
  exit 1
fi

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
apprun_src="$script_dir/appimage-apprun.sh"
if [ ! -f "$apprun_src" ]; then
  echo "Error: missing template AppRun: $apprun_src" >&2
  exit 1
fi

chmod +x "$appimage_path"

work_dir="$(mktemp -d "${TMPDIR:-/tmp}/edge-tools-appimage-patch.XXXXXX")"
cleanup() {
  rm -rf "$work_dir"
}
trap cleanup EXIT

echo "[patch-appimage] Extracting $appimage_path ..."
(
  cd "$work_dir"
  "$appimage_path" --appimage-extract >/dev/null
)

squash_root="$work_dir/squashfs-root"
app_bin="$squash_root/usr/bin/edge-tools-desktop"
if [ ! -d "$squash_root" ] || [ ! -x "$app_bin" ]; then
  echo "Error: extracted AppImage is missing usr/bin/edge-tools-desktop" >&2
  exit 1
fi
if [ ! -x "$squash_root/AppRun.wrapped" ]; then
  echo "Error: extracted AppImage is missing executable AppRun.wrapped" >&2
  exit 1
fi

# Verify the binary uses DT_RUNPATH (overridable by LD_LIBRARY_PATH) and NOT legacy DT_RPATH
if command -v readelf >/dev/null 2>&1; then
  dyn_info="$(readelf -d "$app_bin" 2>/dev/null || true)"
  if echo "$dyn_info" | grep -q "(RPATH)"; then
    echo "Error: $app_bin uses DT_RPATH instead of DT_RUNPATH; host-first LD_LIBRARY_PATH would be ignored" >&2
    exit 1
  fi
  if ! echo "$dyn_info" | grep -q "(RUNPATH)"; then
    echo "Warning: $app_bin has no DT_RUNPATH entry" >&2
  fi
fi

# 1. Install host-first smart AppRun
install -m 755 "$apprun_src" "$squash_root/AppRun"

# 2. In bundled fallback mode, allow explicit GDK_BACKEND overrides instead of
#    unconditionally overwriting it with x11.
gtk_hook="$squash_root/apprun-hooks/linuxdeploy-plugin-gtk.sh"
if [ -f "$gtk_hook" ]; then
  python3 - "$gtk_hook" <<'PY'
import pathlib, re, sys

p = pathlib.Path(sys.argv[1])
text = p.read_text(encoding="utf-8")
updated, count = re.subn(
    r'^([ \t]*)export GDK_BACKEND=(["\']?)x11\2([ \t]*(?:#.*)?)$',
    r'\1export GDK_BACKEND="${GDK_BACKEND:-x11}"\3',
    text,
    flags=re.MULTILINE,
)
if count == 0:
    print(f"[patch-appimage] Warning: no forced GDK_BACKEND=x11 line matched in {p}", file=sys.stderr)
p.write_text(updated, encoding="utf-8")
PY
fi

# 3. Repack into a Type 2 AppImage preserving the original runtime header
#    (zero FUSE required, deterministic in CI containers and local hosts).
repacked_path="$work_dir/repacked.AppImage"

if command -v mksquashfs >/dev/null 2>&1; then
  runtime_offset="$("$appimage_path" --appimage-offset)"
  if ! [[ "$runtime_offset" =~ ^[0-9]+$ ]] || [ "$runtime_offset" -le 0 ]; then
    echo "Error: failed to read valid AppImage runtime offset (got: '$runtime_offset')" >&2
    exit 1
  fi
  echo "[patch-appimage] Repacking with mksquashfs (runtime offset=${runtime_offset}B) ..."
  head -c "$runtime_offset" "$appimage_path" > "$repacked_path"
  mksquashfs "$squash_root" "$work_dir/payload.sqfs" \
    -root-owned -noappend -no-xattrs -comp gzip -no-progress >/dev/null
  cat "$work_dir/payload.sqfs" >> "$repacked_path"
  chmod +x "$repacked_path"
else
  appimagetool_bin="$(command -v appimagetool 2>/dev/null || true)"
  if [ -z "$appimagetool_bin" ]; then
    appimagetool_bin="$(find "${XDG_CACHE_HOME:-$HOME/.cache}/tauri" -maxdepth 2 -name 'appimagetool*' -type f 2>/dev/null | head -n 1 || true)"
  fi
  if [ -z "$appimagetool_bin" ]; then
    echo "Error: neither mksquashfs (squashfs-tools) nor appimagetool is available" >&2
    exit 1
  fi
  chmod +x "$appimagetool_bin"
  echo "[patch-appimage] Repacking with $appimagetool_bin ..."
  ARCH="$(uname -m)" APPIMAGE_EXTRACT_AND_RUN=1 \
    "$appimagetool_bin" --no-appstream "$squash_root" "$repacked_path" >/dev/null
  chmod +x "$repacked_path"
fi

# Sanity-check that the repacked AppImage extracts cleanly and has our AppRun
verify_dir="$work_dir/verify"
mkdir -p "$verify_dir"
(
  cd "$verify_dir"
  "$repacked_path" --appimage-extract AppRun >/dev/null
)
if ! grep -q "EDGE_TOOLS_APPIMAGE_LIB_MODE" "$verify_dir/squashfs-root/AppRun"; then
  echo "Error: repacked AppImage verification failed (patched AppRun not found)" >&2
  exit 1
fi

mv -f "$repacked_path" "$appimage_path"
echo "[patch-appimage] Patched successfully: $appimage_path ($(du -h "$appimage_path" | cut -f1))"
