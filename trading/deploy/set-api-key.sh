#!/usr/bin/env bash
# Owner runs this on the server to save the Anthropic API key in .env.
#   ssh -t root@SERVER bash /opt/zbot/trading/deploy/set-api-key.sh
set -euo pipefail
umask 077
ENV=/opt/zbot/trading/.env
[ -f "$ENV" ] || { echo "Missing $ENV; run setup.sh first." >&2; exit 1; }

printf '\nPaste the API key from console.anthropic.com and press Enter.\n'
read -r -s -p 'API key: ' K
printf '\n'
K=$(printf '%s' "$K" | tr -d '[:space:]')

case "$K" in
  sk-ant-api*) ;;
  sk-ant-*) echo 'Wrong Anthropic API key prefix. Nothing saved.' >&2; unset K; exit 1 ;;
  *) echo 'The key must start with sk-ant-api. Nothing saved.' >&2; unset K; exit 1 ;;
esac

CURL_CONFIG=$(mktemp)
trap 'rm -f "$CURL_CONFIG"; unset K' EXIT
# Curl reads the secret from a 0600 temp config rather than exposing it in process arguments.
printf 'header = "x-api-key: %s"\nheader = "anthropic-version: 2023-06-01"\n' "$K" > "$CURL_CONFIG"
echo 'Checking the key with Anthropic...'
CODE=$(curl --silent --show-error --max-time 20 -o /dev/null -w '%{http_code}' --config "$CURL_CONFIG" 'https://api.anthropic.com/v1/models')
if [ "$CODE" != '200' ]; then
  echo "Anthropic rejected the key (HTTP $CODE). Nothing saved." >&2
  exit 1
fi

sed -i '/^ANTHROPIC_API_KEY=/d' "$ENV"
printf 'ANTHROPIC_API_KEY=%s\n' "$K" >> "$ENV"
chmod 600 "$ENV"
chown zbot:zbot "$ENV"
unset K
systemctl restart zbot-agent
echo 'Done: key saved and Telegram agent restarted.'
