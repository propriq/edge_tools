#!/usr/bin/env bash
# Edge Tools · Host-First Linux AppImage Entrypoint (AppRun)
#
# Why this exists:
# Tauri's default `linuxdeploy-plugin-gtk.sh` bundles Ubuntu 22.04's GTK3,
# WebKitGTK, and Wayland libraries AND hardcodes `GDK_BACKEND=x11` and a
# bundled `GTK_IM_MODULE_FILE`. On newer distros (Arch/Omarchy, Fedora,
# Ubuntu 24.04+) running Wayland + NVIDIA/Mesa + fcitx5/ibus, mixing 2022
# bundled UI libraries with modern host GPU drivers under forced XWayland
# causes severe lag, broken IME, or UI freezes.
#
# Strategy:
# 1. Host-first (default when host has matching-arch native GTK3 + WebKitGTK 4.1):
#    Prepend the host library directory to `LD_LIBRARY_PATH` (which takes
#    precedence over both user Conda/ROS overrides and `DT_RUNPATH=$ORIGIN/../lib`),
#    clean any stale AppImage mount env vars inherited across in-app hot-update
#    restarts, keep native Wayland / IME / GTK theme untouched, and exec
#    `edge-tools-desktop` directly while preserving `$APPIMAGE` for auto-updates.
#    `main.rs` immediately restores the original `LD_LIBRARY_PATH` so child
#    terminals / shells never inherit system library overrides.
# 2. Bundled fallback (minimal/older distros without host `libwebkit2gtk-4.1`,
#    or when `EDGE_TOOLS_APPIMAGE_BUNDLED_LIBS=1` is explicitly set):
#    Fall back cleanly to the bundled `apprun-hooks/*.sh` + `AppRun.wrapped`.

set -e

this_dir="$(readlink -f "$(dirname "$0")")"
app_bin="$this_dir/usr/bin/edge-tools-desktop"

is_stale_appimage_path() {
  case "${1:-}" in
    */.mount_*|*/appimage_extracted_*)
      return 0
      ;;
  esac
  if [ -n "${APPDIR:-}" ] && [ "$APPDIR" != "$this_dir" ]; then
    case "${1:-}" in
      "$APPDIR"|"$APPDIR"/*)
        return 0
        ;;
    esac
  fi
  return 1
}

strip_stale_appimage_entries() {
  local raw="${1:-}"
  local out=""
  local entry
  local IFS=":"
  for entry in $raw; do
    [ -z "$entry" ] && continue
    if is_stale_appimage_path "$entry"; then
      continue
    fi
    if [ -n "$out" ]; then
      out="${out}:${entry}"
    else
      out="$entry"
    fi
  done
  printf '%s' "$out"
}

# Reads ELF magic (bytes 0..3), EI_CLASS (byte 4), and e_machine (bytes 18..19)
# as a compact token like "7f454c46:02:3e00" (x86_64) or "7f454c46:02:b700" (aarch64).
# Prevents 32-bit multilib directories (e.g. /usr/lib on Fedora/openSUSE) from
# falsely matching a 64-bit host binary.
elf_signature() {
  od -An -tx1 -N20 "$1" 2>/dev/null | awk '
    {
      for (i = 1; i <= NF; i++) {
        b[++n] = $i
      }
    }
    END {
      if (n >= 20) {
        printf "%s%s%s%s:%s:%s%s\n", b[1], b[2], b[3], b[4], b[5], b[19], b[20]
      }
    }
  '
}

append_unique_dir() {
  local candidate="$1"
  local real_dir existing
  [ -d "$candidate" ] || return 0
  real_dir="$(readlink -f "$candidate" 2>/dev/null || echo "$candidate")"
  for existing in "${chosen_dirs[@]}"; do
    if [ "$existing" = "$real_dir" ]; then
      return 0
    fi
  done
  chosen_dirs+=("$real_dir")
}

detect_host_lib_path() {
  local bin_sig
  bin_sig="$(elf_signature "$app_bin")"
  case "$bin_sig" in
    7f454c46:*) ;;
    *) bin_sig="" ;;
  esac

  local -a search_dirs=()
  case "$bin_sig" in
    7f454c46:02:3e00)
      search_dirs=(
        "/usr/lib/x86_64-linux-gnu"
        "/lib/x86_64-linux-gnu"
        "/usr/lib64"
        "/lib64"
        "/usr/lib"
        "/lib"
      )
      ;;
    7f454c46:02:b700)
      search_dirs=(
        "/usr/lib/aarch64-linux-gnu"
        "/lib/aarch64-linux-gnu"
        "/usr/lib64"
        "/lib64"
        "/usr/lib"
        "/lib"
      )
      ;;
    *)
      case "$(uname -m 2>/dev/null || echo x86_64)" in
        x86_64|amd64)
          bin_sig="7f454c46:02:3e00"
          search_dirs=(
            "/usr/lib/x86_64-linux-gnu"
            "/lib/x86_64-linux-gnu"
            "/usr/lib64"
            "/lib64"
            "/usr/lib"
            "/lib"
          )
          ;;
        aarch64|arm64)
          bin_sig="7f454c46:02:b700"
          search_dirs=(
            "/usr/lib/aarch64-linux-gnu"
            "/lib/aarch64-linux-gnu"
            "/usr/lib64"
            "/lib64"
            "/usr/lib"
            "/lib"
          )
          ;;
        *)
          search_dirs=(
            "/usr/lib64"
            "/lib64"
            "/usr/lib"
            "/lib"
          )
          ;;
      esac
      ;;
  esac

  # Direct GTK/WebKit/Pango/Atk/Cairo/GLib/Soup/DBus libraries of edge-tools-desktop
  local -a required_libs=(
    "libwebkit2gtk-4.1.so.0"
    "libjavascriptcoregtk-4.1.so.0"
    "libgtk-3.so.0"
    "libgdk-3.so.0"
    "libgdk_pixbuf-2.0.so.0"
    "libsoup-3.0.so.0"
    "libgio-2.0.so.0"
    "libgobject-2.0.so.0"
    "libglib-2.0.so.0"
    "libcairo.so.2"
    "libcairo-gobject.so.2"
    "libpango-1.0.so.0"
    "libpangocairo-1.0.so.0"
    "libatk-1.0.so.0"
    "libdbus-1.so.3"
  )

  # Anchor to the exact native architecture directory where host libwebkit2gtk-4.1 lives
  local primary_dir=""
  local dir candidate_sig
  for dir in "${search_dirs[@]}"; do
    if [ -r "$dir/libwebkit2gtk-4.1.so.0" ]; then
      if [ -n "$bin_sig" ]; then
        candidate_sig="$(elf_signature "$dir/libwebkit2gtk-4.1.so.0")"
        if [ "$candidate_sig" != "$bin_sig" ]; then
          continue
        fi
      fi
      primary_dir="$dir"
      break
    fi
  done

  if [ -z "$primary_dir" ]; then
    return 1
  fi

  local -a ordered_dirs=("$primary_dir")
  for dir in "${search_dirs[@]}"; do
    if [ "$dir" != "$primary_dir" ] && [ -d "$dir" ]; then
      ordered_dirs+=("$dir")
    fi
  done

  chosen_dirs=()
  local lib found_dir
  for lib in "${required_libs[@]}"; do
    found_dir=""
    for dir in "${ordered_dirs[@]}"; do
      if [ -r "$dir/$lib" ]; then
        if [ -n "$bin_sig" ]; then
          candidate_sig="$(elf_signature "$dir/$lib")"
          if [ "$candidate_sig" != "$bin_sig" ]; then
            continue
          fi
        fi
        found_dir="$dir"
        break
      fi
    done
    if [ -z "$found_dir" ]; then
      return 1
    fi
    append_unique_dir "$found_dir"
  done

  # Non-usrmerge safety: include the matching /lib counterpart of primary_dir if
  # distinct, so lower-level host libs never fall back to bundled DT_RUNPATH.
  case "$primary_dir" in
    /usr/lib/x86_64-linux-gnu) append_unique_dir "/lib/x86_64-linux-gnu" ;;
    /usr/lib/aarch64-linux-gnu) append_unique_dir "/lib/aarch64-linux-gnu" ;;
    /usr/lib64) append_unique_dir "/lib64" ;;
    /usr/lib) append_unique_dir "/lib" ;;
  esac

  local IFS=":"
  printf '%s\n' "${chosen_dirs[*]}"
}

if [ "${EDGE_TOOLS_APPIMAGE_BUNDLED_LIBS:-0}" != "1" ] && [ -x "$app_bin" ]; then
  if host_lib_path="$(detect_host_lib_path)"; then
    # Detect if we were restarted from an older bundled AppImage (in-app updater)
    # so we strip dead /tmp/.mount_OLD/... hooks and forced GDK_BACKEND=x11.
    from_bundled_appimage=0
    if [ "${EDGE_TOOLS_APPIMAGE_LIB_MODE:-}" = "bundled" ]; then
      from_bundled_appimage=1
    fi

    for stale_var in \
      GSETTINGS_SCHEMA_DIR \
      GDK_PIXBUF_MODULE_FILE \
      GDK_PIXBUF_MODULEDIR \
      GTK_IM_MODULE_FILE \
      GTK_PATH \
      GTK_EXE_PREFIX \
      GTK_DATA_PREFIX \
      GIO_MODULE_DIR \
      GIO_EXTRA_MODULES \
      GI_TYPELIB_PATH \
      WEBKIT_EXEC_PATH; do
      val="${!stale_var-}"
      if [ -n "$val" ] && is_stale_appimage_path "$val"; then
        from_bundled_appimage=1
        unset "$stale_var"
      fi
    done

    if [ "$from_bundled_appimage" -eq 1 ]; then
      if [ "${GDK_BACKEND:-}" = "x11" ]; then
        unset GDK_BACKEND
      fi
      case "${GTK_THEME:-}" in
        Adwaita:dark|Adwaita:light)
          unset GTK_THEME
          ;;
      esac
    fi

    if [ "${LD_LIBRARY_PATH+set}" = "set" ]; then
      cleaned_ld="$(strip_stale_appimage_entries "$LD_LIBRARY_PATH")"
      if [ -n "$cleaned_ld" ]; then
        export EDGE_TOOLS_ORIG_LD_LIBRARY_PATH_SET=1
        export EDGE_TOOLS_ORIG_LD_LIBRARY_PATH="$cleaned_ld"
      else
        export EDGE_TOOLS_ORIG_LD_LIBRARY_PATH_SET=0
        unset EDGE_TOOLS_ORIG_LD_LIBRARY_PATH || true
      fi
    else
      cleaned_ld=""
      export EDGE_TOOLS_ORIG_LD_LIBRARY_PATH_SET=0
      unset EDGE_TOOLS_ORIG_LD_LIBRARY_PATH || true
    fi
    export EDGE_TOOLS_RESTORE_LD_LIBRARY_PATH=1
    export EDGE_TOOLS_APPIMAGE_LIB_MODE="host"

    # Prepend host_lib_path so Conda/ROS LD_LIBRARY_PATH never shadows host GTK/WebKit
    # while main.rs restores the caller's original LD_LIBRARY_PATH for child terminals.
    if [ -n "$cleaned_ld" ]; then
      export LD_LIBRARY_PATH="${host_lib_path}:${cleaned_ld}"
    else
      export LD_LIBRARY_PATH="${host_lib_path}"
    fi

    # Strip any dead AppImage mount paths from XDG_DATA_DIRS (e.g. after hot-update
    # restart) and append current share dir AFTER host paths.
    if [ -n "${XDG_DATA_DIRS:-}" ]; then
      cleaned_xdg="$(strip_stale_appimage_entries "$XDG_DATA_DIRS")"
      if [ -n "$cleaned_xdg" ]; then
        export XDG_DATA_DIRS="${cleaned_xdg}:${this_dir}/usr/share"
      else
        export XDG_DATA_DIRS="/usr/local/share:/usr/share:${this_dir}/usr/share"
      fi
    else
      export XDG_DATA_DIRS="/usr/local/share:/usr/share:${this_dir}/usr/share"
    fi

    exec "$app_bin" "$@"
  fi
fi

# Fallback: bundled Ubuntu 22.04 GTK/WebKitGTK runtime for systems lacking host webkit2gtk-4.1
export EDGE_TOOLS_APPIMAGE_LIB_MODE="bundled"
if [ -d "$this_dir/apprun-hooks" ]; then
  for hook in "$this_dir"/apprun-hooks/*.sh; do
    [ -f "$hook" ] || continue
    # shellcheck source=/dev/null
    source "$hook"
  done
fi
if [ -x "$this_dir/AppRun.wrapped" ]; then
  exec "$this_dir/AppRun.wrapped" "$@"
fi
exec "$app_bin" "$@"
