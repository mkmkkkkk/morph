#!/bin/bash
# Sync Claude OAuth credentials from macOS Keychain to Docker container
# This ensures Morph relay and Swift menubar plugin use the same token.
# Run via launchd every 5 minutes.

CONTAINER="claude-sandbox"
CREDS_PATH="/home/claude-user/.claude/.credentials.json"

# Read from Keychain
RAW=$(security find-generic-password -s "Claude Code-credentials" -a "$(whoami)" -w 2>/dev/null)
if [ -z "$RAW" ]; then
  echo "[sync-creds] No credentials in Keychain"
  exit 1
fi

# Write to container
docker exec "$CONTAINER" bash -c "echo '$RAW' > $CREDS_PATH" 2>/dev/null
if [ $? -eq 0 ]; then
  echo "[sync-creds] OK $(date +%H:%M:%S)"
else
  echo "[sync-creds] Container not running"
  exit 1
fi
