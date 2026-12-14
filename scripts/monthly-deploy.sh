#!/usr/bin/env bash
# Builds and deploys github/main from a tree of its own. The Career drawing ends a job still
# going, the learning line and the axis at the month of the build, so the site has to be
# rebuilt every month to stay current. A systemd user timer on beryllium runs this on the
# 1st (/etc/nixos/hosts/beryllium/cv-deploy.nix). It logs to cv-preview/tests and, if a step
# fails, leaves the live site as it was and adds an item to the personal list. --dry-run
# stops short of the upload
set -euo pipefail

upload='wrangler deploy'
[ "${1:-}" = --dry-run ] && upload='wrangler deploy --dry-run'

repo=$HOME/projects/cv
tree=$HOME/projects/worktrees/cv/deploy
log=$HOME/projects/cv-preview/tests/$(date +%Y%m%d-%H%M)-monthly-deploy.log

exec >"$log" 2>&1

failed() {
  personal add "Fix the monthly CV deploy" --area "Personal/cv" \
    --notes "scripts/monthly-deploy.sh failed on $(date +%F), so the live site still shows last month on the Career drawing. Log: $log" || true
}
trap failed ERR

# Only the github remote: a fetch of every remote reaches codeberg, which asks for a key
git -C "$repo" fetch github main
if [ -d "$tree" ]; then
  git -C "$tree" checkout --force --detach github/main
else
  git -C "$repo" worktree add --detach "$tree" github/main
fi
cd "$tree"
[ -e node_modules ] || ln -s "$repo/node_modules" node_modules
git log -1 --format='%h %s'

nix develop "$repo" --command bash -c "npm run build && E2E_PREBUILT=1 playwright test && $upload"
