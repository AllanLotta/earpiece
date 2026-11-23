#!/bin/zsh
# One-time setup for Developer ID signing + notarization of Earpiece releases
# (for maintainers and forks that publish their own builds).
#
#   ./scripts/setup-signing.sh identity.p12
#       an exported "Developer ID Application" identity (asks its password)
#
#   ./scripts/setup-signing.sh --key devid.key
#       builds the .p12 from the Developer ID Application certificate in your
#       login keychain and its private key file (no password to type)
#
# You also need an app-specific password for the Apple ID that owns the team
# (account.apple.com › Sign-In and Security › App-Specific Passwords).
#
# It checks the identity, checks the notarization credentials with Apple (saved
# locally as the notarytool profile "earpiece"), and stores the six GitHub
# Actions secrets that .github/workflows/release.yml uses. Passwords are read
# hidden and piped straight to gh; nothing is written to disk except a temp
# file that is deleted on exit.
set -euo pipefail
export GH_PAGER=cat PAGER=cat
cd "$(dirname "$0")/.."

REPO=${EARPIECE_REPO:-$(gh repo view --json nameWithOwner -q .nameWithOwner)}
pkcs12() { openssl pkcs12 "$@" -legacy 2>/dev/null || openssl pkcs12 "$@"; }
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
chmod 700 "$WORK"

if [[ ${1:-} == "--key" && -f ${2:-} ]]; then
  KEY=$2
  security find-certificate -a -c "Developer ID Application" -p > "$WORK/all.pem" 2>/dev/null || true
  [[ -s "$WORK/all.pem" ]] || { echo "✗ No Developer ID Application certificate in your keychain."; exit 1; }
  OUR_KEY=$(openssl pkey -in "$KEY" -pubout | openssl sha256)
  # The keychain may hold several: keep the one issued for this key.
  awk '/BEGIN CERT/{n++} {print > (dir "/c" n ".pem")}' dir="$WORK" "$WORK/all.pem"
  CERT=""
  for c in "$WORK"/c*.pem; do
    [[ "$(openssl x509 -in "$c" -noout -pubkey | openssl sha256)" == "$OUR_KEY" ]] && { CERT=$c; break; }
  done
  [[ -n "$CERT" ]] || { echo "✗ None of the keychain's Developer ID certificates matches $KEY."; exit 1; }
  P12_PASSWORD=$(openssl rand -base64 24)
  P12="$WORK/devid.p12"
  pkcs12 -export -in "$CERT" -inkey "$KEY" -out "$P12" -passout "pass:$P12_PASSWORD"
elif [[ -f ${1:-} ]]; then
  P12=$1
  read -s "P12_PASSWORD?Password of $(basename "$P12") (hidden): "; echo
else
  sed -n '2,19p' "$0"; exit 1
fi

# The .p12 must hold exactly one Developer ID Application certificate and its key.
CERTS=$(pkcs12 -in "$P12" -nokeys -passin "pass:$P12_PASSWORD" | openssl crl2pkcs7 -nocrl -certfile /dev/stdin \
  | openssl pkcs7 -print_certs -noout | grep '^subject' || true)
KEYS=$(pkcs12 -in "$P12" -nocerts -nodes -passin "pass:$P12_PASSWORD" | grep -c 'BEGIN .*PRIVATE KEY' || true)
COUNT=$(echo "$CERTS" | grep -c 'subject' || true)
if [[ "$COUNT" != 1 || "$KEYS" != 1 || "$CERTS" != *"Developer ID Application"* ]]; then
  echo "✗ The .p12 must contain exactly one 'Developer ID Application' certificate and its key."
  echo "  Found $COUNT certificate(s) and $KEYS key(s)."
  exit 1
fi
IDENTITY=$(echo "$CERTS" | sed -E 's/.*CN ?= ?([^,/]+\([A-Z0-9]+\)).*/\1/')
TEAM_ID=$(echo "$IDENTITY" | sed -E 's/.*\(([A-Z0-9]+)\)$/\1/')
echo "→ Certificate: $IDENTITY"
echo "→ Team ID:     $TEAM_ID"
echo "→ Repository:  $REPO"
echo

read "APPLE_ID?Apple ID email of the account that owns team $TEAM_ID: "
read -s "APP_PASSWORD?App-specific password (hidden): "; echo

echo "→ Checking the notarization credentials with Apple…"
xcrun notarytool store-credentials earpiece --apple-id "$APPLE_ID" --team-id "$TEAM_ID" --password "$APP_PASSWORD" >/dev/null
xcrun notarytool history --keychain-profile earpiece >/dev/null
echo "✓ Credentials work (also saved locally as notarytool profile 'earpiece')"

echo "→ Saving GitHub Actions secrets in $REPO…"
base64 -i "$P12" | gh secret set MACOS_CERTIFICATE_P12 -R "$REPO"
printf '%s' "$P12_PASSWORD" | gh secret set MACOS_CERTIFICATE_PASSWORD -R "$REPO"
printf '%s' "$IDENTITY" | gh secret set MACOS_SIGN_ID -R "$REPO"
printf '%s' "$APPLE_ID" | gh secret set NOTARY_APPLE_ID -R "$REPO"
printf '%s' "$TEAM_ID" | gh secret set NOTARY_TEAM_ID -R "$REPO"
printf '%s' "$APP_PASSWORD" | gh secret set NOTARY_PASSWORD -R "$REPO"
unset P12_PASSWORD APP_PASSWORD
echo "✓ Secrets set:"
gh secret list -R "$REPO"
echo
echo "Next: push a tag matching VERSION (git tag v\$(cat VERSION) && git push --tags) to publish a signed release."
