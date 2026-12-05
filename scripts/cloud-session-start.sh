#!/bin/bash
# SessionStart hook: in Claude Code cloud sessions, bring node_modules up to date with the lockfile.
# The environment's setup script runs `npm ci` once and is cached for days, so the lockfile can move on.
[ "$CLAUDE_CODE_REMOTE" = "true" ] || exit 0
cd "$(dirname "$0")/.." || exit 0
stamp=node_modules/.somnio-lock-hash
want=$(sha256sum package-lock.json | cut -d' ' -f1)
if [ ! -d node_modules ] || [ "$(cat "$stamp" 2>/dev/null)" != "$want" ]; then
  if npm ci --no-audit --no-fund >/dev/null 2>&1; then
    echo "$want" > "$stamp"
  else
    echo "somnio: npm ci failed; run it by hand" >&2
  fi
fi
exit 0
