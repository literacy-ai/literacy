#!/usr/bin/env bash
# Runs only on disposable, protected GitHub-hosted signing runners.
set -euo pipefail
[[ "$DRY_RUN" == false && "$GITHUB_ACTIONS" == true && "$GITHUB_REF" == refs/heads/main ]]
umask 077
export LITERACY_RELEASE=1
# Stops here if publisher settings are incomplete, or missing without DESKTOP_UNSIGNED.
signing=$(node scripts/signing.mjs)
echo "signing=$signing" >> "$GITHUB_OUTPUT"
if [[ "$signing" == unsigned ]]; then
  echo "::warning::Building $RUNNER_OS without a publisher certificate. Users will see a security warning."
  unset CSC_LINK CSC_KEY_PASSWORD CSC_NAME MAC_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER
  export LITERACY_UNSIGNED=1
elif [[ "$RUNNER_OS" == macOS ]]; then
  chain="$RUNNER_TEMP/publisher.keychain-db"
  cert="$RUNNER_TEMP/publisher.p12"
  export APPLE_API_KEY="$RUNNER_TEMP/AuthKey_${APPLE_API_KEY_ID:?}.p8"
  trap 'rm -f "$cert" "$APPLE_API_KEY"; security delete-keychain "$chain" || true' EXIT
  printf '%s' "${CSC_LINK:?}" | base64 -D > "$cert"
  printf '%s\n' "${MAC_API_KEY:?}" > "$APPLE_API_KEY"
  password=$(openssl rand -hex 32)
  security create-keychain -p "$password" "$chain"
  security set-keychain-settings -lut 3600 "$chain"
  security unlock-keychain -p "$password" "$chain"
  security import "$cert" -k "$chain" -P "${CSC_KEY_PASSWORD:?}" -T /usr/bin/codesign
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$chain" >/dev/null
  security list-keychains -d user -s "$chain" "$HOME/Library/Keychains/login.keychain-db"
  unset CSC_LINK CSC_KEY_PASSWORD MAC_API_KEY
  export LITERACY_NOTARIZE=1
elif [[ "$RUNNER_OS" == Windows ]]; then
  : "${CSC_LINK:?}" "${CSC_KEY_PASSWORD:?}" "${CSC_NAME:?}"
else
  unset CSC_LINK CSC_KEY_PASSWORD CSC_NAME
fi
umask 022
node scripts/build.mjs
