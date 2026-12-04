#!/usr/bin/env bash
# One-time setup. Then connect this repo in the Fly dashboard (quack-api > Deployments) to deploy on push.
#
# In HetrixTools, a key that may only read, limited to the API calls v3 Uptime Monitors, v3 Uptime Report, v3 Downtimes
# and v3 Status Pages. In New Relic, the user key of quack-api, a basic user in the User group: the free plan has no
# Read only role.
set -euo pipefail
fly apps create quack-api --org quackhost
read -rsp 'HetrixTools API key: ' hetrixtools && echo
read -rsp 'New Relic user key (NRAK-...): ' newrelic && echo
read -rsp 'Deploy hook for status.quack.host (Cloudflare Pages: status > Settings > Builds > Deploy hooks): ' hook && echo
# Through stdin, so no key is on a command line.
printf 'HETRIXTOOLS_API_KEY=%s\nNEW_RELIC_API_KEY=%s\nSTATUS_DEPLOY_HOOK=%s\n' "$hetrixtools" "$newrelic" "$hook" | fly secrets import -a quack-api --stage
fly deploy --ha=false
fly certs add api.quack.host -a quack-api
# In quack.host's DNS records in Cloudflare: api, an A record to the v4 address and an AAAA to the v6, proxy off.
fly ips list -a quack-api
