#!/usr/bin/env bash
# Logs Docker in to the ECR pull-through cache of Docker Hub and exports
# DOCKER_HUB for the build. Called by action.yml; contract test:
# tests/unit/docker-hub-cache-action.test.ts.
#
# Input (environment):
#   CACHE_ROLE      role to assume through GitHub OIDC; its credentials exist
#                   only in this process
#   CACHE_REGISTRY  <account>.dkr.ecr.<region>.amazonaws.com
#   CACHE_PREFIX    the repository prefix of the pull-through cache rule
#   GITHUB_ENV      file the runner reads exported variables from
#
# Output: DOCKER_HUB=<registry>/<prefix> in GITHUB_ENV after a good login.
# DOCKER_HUB=docker.io and a warning when STS, ECR or the login refuses: the
# build then pulls from Docker Hub, as before the cache. Exit 1 only for a
# workflow bug: no OIDC token permission, or a registry that is not ECR.
set -euo pipefail

: "${GITHUB_ENV:?GITHUB_ENV is not set}"
: "${CACHE_ROLE:?CACHE_ROLE is not set}"
: "${CACHE_REGISTRY:?CACHE_REGISTRY is not set}"
: "${CACHE_PREFIX:?CACHE_PREFIX is not set}"

region="$(printf '%s' "$CACHE_REGISTRY" | sed -n 's/^[0-9]\{12\}\.dkr\.ecr\.\([a-z0-9-]*\)\.amazonaws\.com$/\1/p')"
if [ -z "$region" ]; then
  echo "::error::docker-hub-cache: '$CACHE_REGISTRY' is not an ECR registry host (<account>.dkr.ecr.<region>.amazonaws.com)"
  exit 1
fi
if [ -z "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ] || [ -z "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" ]; then
  echo "::error::docker-hub-cache: this job cannot mint a GitHub OIDC token. Add 'permissions: id-token: write' to the job."
  exit 1
fi

# Workflow-command data unescapes %25, so a literal % must be sent as %25.
mask() { printf '::add-mask::%s\n' "$(printf '%s' "$1" | sed 's/%/%25/g')"; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

fallback() {
  echo "::warning title=Docker Hub cache not used::$1 This job pulls its base images from Docker Hub, with its pull limit (429)."
  echo "DOCKER_HUB=docker.io" >>"$GITHUB_ENV"
  echo "DOCKER_HUB=docker.io (fallback)"
  exit 0
}

# First line of a captured error, without workflow-command syntax.
reason() { head -c 300 "$1" | tr '\n' ' ' | sed 's/::/: /g'; }

oidc="$(curl -sSf --retry 2 -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
  "${ACTIONS_ID_TOKEN_REQUEST_URL}&audience=sts.amazonaws.com" 2>"$work/err" | jq -r '.value // empty')" || oidc=""
[ -n "$oidc" ] || fallback "GitHub returned no OIDC token: $(reason "$work/err")."
mask "$oidc"

# 3600 s: an ECR login token stops working when the role session that minted it
# ends, and a build pulls base layers for up to its 25 min job timeout.
if ! creds="$(env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u AWS_SESSION_TOKEN -u AWS_PROFILE \
  aws sts assume-role-with-web-identity --region "$region" \
  --role-arn "$CACHE_ROLE" --role-session-name "gha-docker-hub-cache-${GITHUB_RUN_ID:-local}" \
  --web-identity-token "$oidc" --duration-seconds 3600 \
  --query Credentials --output json 2>"$work/err")"; then
  fallback "Cannot assume $CACHE_ROLE: $(reason "$work/err")."
fi
unset oidc
AWS_ACCESS_KEY_ID="$(jq -r .AccessKeyId <<<"$creds")"
AWS_SECRET_ACCESS_KEY="$(jq -r .SecretAccessKey <<<"$creds")"
AWS_SESSION_TOKEN="$(jq -r .SessionToken <<<"$creds")"
unset creds
mask "$AWS_SECRET_ACCESS_KEY"
mask "$AWS_SESSION_TOKEN"
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
unset AWS_PROFILE

if ! password="$(aws ecr get-login-password --region "$region" 2>"$work/err")" || [ -z "$password" ]; then
  fallback "ECR in $region gave no login token: $(reason "$work/err")."
fi
mask "$password"
if ! printf '%s' "$password" | docker login --username AWS --password-stdin "$CACHE_REGISTRY" >"$work/err" 2>&1; then
  fallback "docker login to $CACHE_REGISTRY failed: $(reason "$work/err")."
fi
unset password

echo "DOCKER_HUB=$CACHE_REGISTRY/$CACHE_PREFIX" >>"$GITHUB_ENV"
echo "DOCKER_HUB=$CACHE_REGISTRY/$CACHE_PREFIX: base images come from the ECR pull-through cache of Docker Hub."
