#!/usr/bin/env bash
# Standalone Docker checks. No app .env, host ports, existing cluster or live data.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
mkdir -p e2e-runs
log=$(mktemp "$PWD/e2e-runs/stability.XXXXXX")
echo "Saving output to $log"
exec > >(tee "$log") 2>&1
docker version --format 'Docker server {{.Server.Version}}'
unset RECOVERY_IMAGE
export PAGES=${PAGES:-10000} ROWS=${ROWS:-5000} READERS=${READERS:-20} EDITORS=${EDITORS:-5} ROUNDS=${ROUNDS:-25}
project="literacy-check-$(date +%s)-$$"
recovery() { docker compose --env-file /dev/null -p "$project-recovery" -f tests/backups/compose.yml "$@"; }
load() { docker compose --env-file /dev/null -p "$project-load" -f tests/load/compose.yml "$@"; }
cleanup() {
  recovery down -v --timeout 10 || true
  load down -v --timeout 10 || true
}
trap cleanup EXIT
failed=0
echo "Running backup, recovery and upgrade checks"
recovery up --build --exit-code-from recovery || failed=1
echo "Running authentication, permission and collaboration regression tests"
if load build bench && load up -d --wait db; then
  load run --rm -T --no-deps -e E2E_DATABASE_URL=postgres://postgres:fixture@db:5432/literacy_bench \
    -v "$PWD/server:/app/server:ro" -v "$PWD/docs:/app/docs:ro" bench \
    node_modules/.bin/playwright test --config=tests/e2e --workers=1 --reporter=list --timeout=90000 \
    security-races.spec.ts import-robustness.spec.ts stability.spec.ts || failed=1
else
  failed=1
fi
echo "Running concurrent reads, searches and edits"
load up --build --force-recreate --exit-code-from bench || failed=1
echo "Stabilization complete (exit $failed)"
exit "$failed"
