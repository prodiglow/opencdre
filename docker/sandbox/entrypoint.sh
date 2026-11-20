#!/usr/bin/env bash
set -euo pipefail

: "${TOKEN_PROXY_URL:?TOKEN_PROXY_URL must be set}"
: "${OPENCDRE_TASK_TOKEN:?OPENCDRE_TASK_TOKEN must be set}"
: "${BASE_SHA:?BASE_SHA must be set}"

proxy_base="${TOKEN_PROXY_URL%/}"

export ANTHROPIC_BASE_URL="${proxy_base}"
export ANTHROPIC_AUTH_TOKEN="${OPENCDRE_TASK_TOKEN}"
export OPENAI_BASE_URL="${proxy_base}/v1"
export OPENAI_API_KEY="${OPENCDRE_TASK_TOKEN}"

if [ -z "${HOME:-}" ] || [ "${HOME}" = "/home/node" ]; then
  export HOME="/home/sandbox"
else
  export HOME
fi
export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
export XDG_CACHE_HOME="${XDG_CACHE_HOME:-$HOME/.cache}"
export XDG_DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
export NPM_CONFIG_CACHE="${NPM_CONFIG_CACHE:-$HOME/.npm}"
export PNPM_HOME="${PNPM_HOME:-$HOME/.local/share/pnpm}"
mkdir -p "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$XDG_DATA_HOME" "$NPM_CONFIG_CACHE" "$PNPM_HOME"

export GIT_AUTHOR_NAME="${GIT_AUTHOR_NAME:-opencdre-bot}"
export GIT_AUTHOR_EMAIL="${GIT_AUTHOR_EMAIL:-bot@opencdre.dev}"
export GIT_COMMITTER_NAME="${GIT_COMMITTER_NAME:-$GIT_AUTHOR_NAME}"
export GIT_COMMITTER_EMAIL="${GIT_COMMITTER_EMAIL:-$GIT_AUTHOR_EMAIL}"

git config --global --add safe.directory /workspace

cd /workspace

cmd_exit=0
if [ "$#" -gt 0 ]; then
  set +e
  "$@"
  cmd_exit=$?
  set -e
fi

if [ -d /workspace/.git ]; then
  rm -f /workspace/.opencdre-attempt.bundle

  if [ -n "$(git -c core.hooksPath=/dev/null status --porcelain)" ]; then
    git -c core.hooksPath=/dev/null add -A
    git -c core.hooksPath=/dev/null commit -m "chore(opencdre): auto-commit sandbox edits"
  fi

  if [ "$(git rev-list --count "${BASE_SHA}..HEAD")" -gt 0 ]; then
    git bundle create /workspace/.opencdre-attempt.bundle "${BASE_SHA}..HEAD"
  fi
fi

exit "$cmd_exit"
