#!/bin/bash
# Setup persistent SSH reverse tunnel from Mac → AWS
# This lets morph-hub on AWS reach the Mac relay at localhost:3000
#
# Run this ON THE MAC. It creates an autossh tunnel:
# AWS:localhost:3000 → Mac:localhost:3000 (Docker relay)
#
# Requires: autossh installed on Mac (brew install autossh)

KEY="$HOME/.ssh/clawdbot-key.pem"
HOST="ubuntu@your-hub-host.example.com"
LOCAL_PORT=3000   # Mac Docker relay
REMOTE_PORT=3100  # AWS-side port (avoid conflict with anything on AWS)

echo "=== Setting up SSH tunnel: AWS:${REMOTE_PORT} → Mac:${LOCAL_PORT} ==="

# Test connectivity
ssh -i "$KEY" -o ConnectTimeout=5 "$HOST" "echo 'SSH OK'" || { echo "SSH failed"; exit 1; }

# Start persistent tunnel with autossh
# -M 0 = no monitoring port, rely on ServerAliveInterval
# -R = remote port forward
# -N = no command, just tunnel
# -f = background
autossh -M 0 \
  -f -N \
  -o "ServerAliveInterval=30" \
  -o "ServerAliveCountMax=3" \
  -o "ExitOnForwardFailure=yes" \
  -i "$KEY" \
  -R "${REMOTE_PORT}:localhost:${LOCAL_PORT}" \
  "$HOST"

echo "Tunnel started: AWS:${REMOTE_PORT} → Mac:${LOCAL_PORT}"
echo ""
echo "Test from AWS: curl http://localhost:${REMOTE_PORT}/health"
echo ""
echo "Set RELAY_DIRECT=http://localhost:${REMOTE_PORT} in hub .env"
