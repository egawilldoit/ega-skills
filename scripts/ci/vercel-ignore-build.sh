#!/usr/bin/env bash
# Shared Vercel Ignored Build Step for EGA Skills Console and MCP.
# Exit 0 skips the deployment; exit 1 builds it.
# Only known documentation-only paths may skip. All uncertainty builds.
set -u

build() {
  printf '[vercel-ignore] BUILD: %s\n' "$*"
  exit 1
}

skip() {
  printf '[vercel-ignore] SKIP: %s\n' "$*"
  exit 0
}

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)" \
  || build 'Cannot locate script directory'
repo_root="$(git -C "$script_dir" rev-parse --show-toplevel 2>/dev/null)" \
  || build 'Cannot locate Git repository'

# Vercel provides the last successful deployment SHA for this project/branch.
base="${VERCEL_GIT_PREVIOUS_SHA:-}"
if [[ ! "$base" =~ ^[[:xdigit:]]{40}$ ]]; then
  build 'Missing or invalid previous successful deployment SHA'
fi

# Shallow clones may omit the previous SHA. Build rather than guess.
git -C "$repo_root" cat-file -e "${base}^{commit}" 2>/dev/null \
  || build 'Previous deployment commit unavailable locally'
git -C "$repo_root" merge-base --is-ancestor "$base" HEAD 2>/dev/null \
  || build 'Previous deployment commit not an ancestor of HEAD'

changes_file="$(mktemp)" || build 'Cannot create temporary diff file'
trap 'rm -f "$changes_file"' EXIT

# --no-renames includes both old and new paths for moved files.
git -C "$repo_root" diff --no-ext-diff --no-renames --name-only -z "$base" HEAD -- \
  > "$changes_file" || build 'Cannot calculate changed files'

while IFS= read -r -d '' changed; do
  case "$changed" in
    README.md|CONTRIBUTING.md|AGENTS.md|docs/*)
      printf '[vercel-ignore] Documentation-only: %s\n' "$changed"
      ;;
    *)
      build "Deployment-relevant or unclassified change: $changed"
      ;;
  esac
done < "$changes_file"

skip 'No deployment-relevant changes since last successful deployment'
