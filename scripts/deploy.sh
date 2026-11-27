#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
plugins="${HOME}/.config/opencode/plugins"
stamp="$(date +%Y%m%d-%H%M%S)"
backup="${HOME}/.config/opencode/plugin-backups/endurance-${stamp}"

mkdir -p "${plugins}/endurance-tui"

if [ -f "${plugins}/continue.ts" ] || [ -d "${plugins}/continue-tui" ]; then
  mkdir -p "${backup}"
  if [ -f "${plugins}/continue.ts" ]; then
    cp "${plugins}/continue.ts" "${backup}/continue.ts"
  fi
  if [ -d "${plugins}/continue-tui" ]; then
    cp -R "${plugins}/continue-tui" "${backup}/continue-tui"
  fi
fi

cp "${root}/plugin/endurance.ts" "${plugins}/endurance.ts"
cp "${root}/plugin/tui.tsx" "${plugins}/endurance-tui/tui.tsx"
cp "${root}/plugin/tui-package.json" "${plugins}/endurance-tui/package.json"

rm -f "${plugins}/continue.ts"
rm -rf "${plugins}/continue-tui"

echo "deployed ${plugins}/endurance.ts and ${plugins}/endurance-tui/"
if [ -d "${backup}" ]; then
  echo "old continue files backed up to ${backup}"
fi
