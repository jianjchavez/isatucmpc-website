#!/usr/bin/env bash
set -euo pipefail
: "${PR_BASE_SHA:?PR_BASE_SHA is required}"
: "${PR_HEAD_SHA:?PR_HEAD_SHA is required}"
git_version=$(git version)
if [[ ! "$git_version" =~ ^git\ version\ ([0-9]+)\.([0-9]+) ]] ||
  (( BASH_REMATCH[1] < 2 || (BASH_REMATCH[1] == 2 && BASH_REMATCH[2] < 36) )); then
  echo 'Git >= 2.36 is required for --diff-merges=remerge secret scanning' >&2
  exit 2
fi
for sha in "$PR_BASE_SHA" "$PR_HEAD_SHA"; do
  [[ "$sha" =~ ^[0-9a-fA-F]{40}$ ]] || { echo 'Expected a full commit SHA' >&2; exit 2; }
  git cat-file -e "$sha^{commit}"
done
[[ $(gitleaks version) == 8.24.3 ]] || { echo 'gitleaks 8.24.3 is required' >&2; exit 2; }
# Two-dot excludes ALL commits reachable from the base, including when the
# branches diverge. Scan the PR history, not merely its final working tree.
# Remerge patches include only merge-resolution changes, with file paths.
# Gitleaks scans added lines, so removing a base credential is safe, while a
# secret added and later removed anywhere in PR history still fails.
gitleaks git --config .gitleaks.toml --redact=100 --no-banner \
  --log-opts="--diff-merges=remerge ${PR_BASE_SHA}..${PR_HEAD_SHA}" .
