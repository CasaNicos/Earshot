#!/usr/bin/env bash
# Get a real, trusted HTTPS certificate for this machine from Tailscale, so phones
# open Earshot with no "connection is not private" warning.
#
# One-time setup first: in the Tailscale admin console, DNS page, turn on
# "HTTPS Certificates" (and MagicDNS if it is off).
#
# Then run:   sudo scripts/tailscale-https.sh
# Run it again every couple of months; the certificate lasts 90 days.
set -euo pipefail
cd "$(dirname "$0")/.."
NAME="$(tailscale status --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))')"
OWNER="$(stat -c %U .)"
mkdir -p certs
tailscale cert --cert-file certs/ts.crt --key-file certs/ts.key "$NAME"
chown "$OWNER" certs/ts.crt certs/ts.key
chmod 600 certs/ts.key
echo
echo "Certificate saved for $NAME."
echo "Restart the server to use it:   scripts/stop.sh && scripts/start.sh"
echo "Phones then open:               https://$NAME:8443"
