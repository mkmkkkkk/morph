#!/bin/bash
# Deploy morph-hub to AWS EC2 (OpenClaw instance)
set -e

HOST="ubuntu@your-hub-host.example.com"
KEY="$HOME/.ssh/clawdbot-key.pem"
REMOTE_DIR="/opt/morph-hub"

echo "=== Deploying morph-hub to AWS ==="

# 1. Create remote dir
ssh -i "$KEY" "$HOST" "sudo mkdir -p $REMOTE_DIR && sudo chown ubuntu:ubuntu $REMOTE_DIR"

# 2. Upload files
scp -i "$KEY" index.js package.json .env "$HOST:$REMOTE_DIR/"

# 3. Install deps + setup systemd
ssh -i "$KEY" "$HOST" bash <<'REMOTE'
set -e
cd /opt/morph-hub

# Load .env
set -a; source .env; set +a

# Install deps
npm install --production 2>&1 | tail -3

# Create systemd service
sudo tee /etc/systemd/system/morph-hub.service > /dev/null <<EOF
[Unit]
Description=Morph Hub — heartbeat + cron scheduler
After=network.target

[Service]
Type=simple
User=ubuntu
WorkingDirectory=/opt/morph-hub
EnvironmentFile=/opt/morph-hub/.env
ExecStart=/usr/bin/node /opt/morph-hub/index.js
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable morph-hub
sudo systemctl restart morph-hub

sleep 2
echo "=== Status ==="
sudo systemctl status morph-hub --no-pager | head -15
echo ""
echo "=== Health check ==="
curl -s http://localhost:3900/health
echo ""
REMOTE

echo ""
echo "=== Deploy complete ==="
