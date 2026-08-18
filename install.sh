#!/usr/bin/env sh
# One-command installer for dsh-plugin-manager into a DeepSeek Harness profile.
#
# Usage:
#   ./install.sh                 # install into profile 'web' from this repo path
#   ./install.sh -p myprofile    # pick a different profile
#   ./install.sh -s "github:owner/repo"   # install from GitHub once published
#
# This wraps the official `dsh plugin --profile <name> add <spec>` command,
# which installs the dependency AND auto-registers the bundle (because the
# package declares `dsh.bundle`). Restart dsh afterwards, then open
# Settings -> Plugins -> Plugin Manager.
#
# Windows note: when run under Git Bash / MSYS2 this script converts the local
# path to Windows form via cygpath so pnpm (a Windows-native tool) can resolve
# it. On POSIX it uses the plain POSIX path.

set -e

PROFILE="web"
SPEC=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    -p|--profile)
      PROFILE="$2"
      shift 2
      ;;
    -s|--spec|--source)
      SPEC="$2"
      shift 2
      ;;
    *)
      echo "unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if [ -z "$SPEC" ]; then
  SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
  OWN_REPO_PATH="$SCRIPT_DIR"
  # Git Bash / MSYS: translate /d/... -> D:/... for the native pnpm binary.
  if command -v cygpath >/dev/null 2>&1; then
    OWN_REPO_PATH=$(cygpath -w "$SCRIPT_DIR" | tr '\' '/')
  fi
  SPEC="file:$OWN_REPO_PATH"
  echo "Using local source: $SPEC"
fi

echo "Installing dsh-plugin-manager into profile '$PROFILE' from: $SPEC"

command -v dsh >/dev/null 2>&1 || {
  echo "error: 'dsh' not found on PATH — is DeepSeek Harness installed?" >&2
  exit 127
}

dsh plugin --profile "$PROFILE" add "$SPEC"

echo ""
echo "OK: dsh-plugin-manager installed into profile '$PROFILE'."
echo "Next steps:"
echo "  1. Restart dsh."
echo "  2. Open  Settings -> Plugins -> Plugin Manager  to manage plugins."
