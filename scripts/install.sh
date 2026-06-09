#!/bin/bash
set -euo pipefail

MORPH_DIR="$(cd "$(dirname "$0")/.." && pwd)"
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

echo "Installing Morph..."
echo ""

# ── 1. Prerequisites ──
MISSING=0

# Node ≥ 20
if ! command -v node &>/dev/null; then
  echo -e "${RED}✗ Node.js not found${NC} — install via https://nodejs.org or nvm"
  MISSING=1
else
  NODE_MAJOR=$(node -v | sed 's/v//' | cut -d. -f1)
  if [ "$NODE_MAJOR" -lt 20 ]; then
    echo -e "${RED}✗ Node.js $(node -v) too old${NC} — need ≥ 20"
    MISSING=1
  else
    echo -e "${GREEN}✓${NC} Node.js $(node -v)"
  fi
fi

# Claude Code
if ! command -v claude &>/dev/null; then
  echo -e "${RED}✗ Claude Code not found${NC} — install via: npm install -g @anthropic-ai/claude-code"
  MISSING=1
else
  echo -e "${GREEN}✓${NC} Claude Code found"
fi

# Ghostty
if [ ! -d "/Applications/Ghostty.app" ]; then
  echo -e "${RED}✗ Ghostty not found${NC} — install from https://ghostty.org"
  MISSING=1
else
  echo -e "${GREEN}✓${NC} Ghostty found"
fi

if [ "$MISSING" -ne 0 ]; then
  echo ""
  echo -e "${RED}Missing prerequisites. Install them and re-run 'make install'.${NC}"
  exit 1
fi

echo ""

# ── 2. Install dependencies ──
echo "Installing dependencies..."
for dir in relay worker cli; do
  echo "  npm install in $dir/"
  (cd "$MORPH_DIR/$dir" && npm install --no-audit --no-fund --loglevel=error)
done
echo -e "${GREEN}✓${NC} Dependencies installed"
echo ""

# ── 3. Generate config ──
STATIC_TOKEN=$(openssl rand -hex 16)
JWT_SECRET=$(openssl rand -hex 32)
WORKER_TOKEN=$(openssl rand -hex 16)

# relay/.env
if [ -f "$MORPH_DIR/relay/.env" ]; then
  echo -e "${YELLOW}→${NC} relay/.env already exists, skipping"
else
  cat > "$MORPH_DIR/relay/.env" <<ENVEOF
PORT=3001
JWT_SECRET=$JWT_SECRET
STATIC_TOKEN=$STATIC_TOKEN
DB_PATH=./data/relay.db
ALLOWED_ACCOUNTS=static-user
CORS_ORIGINS=http://localhost:5173,http://localhost:4173
WORKER_TOKEN=$WORKER_TOKEN
ENVEOF
  echo -e "${GREEN}✓${NC} Generated relay/.env"
fi

# worker/.env
if [ -f "$MORPH_DIR/worker/.env" ]; then
  echo -e "${YELLOW}→${NC} worker/.env already exists, skipping"
else
  cat > "$MORPH_DIR/worker/.env" <<ENVEOF
RELAY_URL=http://localhost:3001
WORKER_TOKEN=$WORKER_TOKEN
WORKER_ID=mac-main
WORKER_TYPE=mac
WORK_DIR=$HOME
MAX_SESSIONS=10
ENVEOF
  echo -e "${GREEN}✓${NC} Generated worker/.env"
fi

# Token file for CLI wrapper
TOKEN_FILE="$HOME/.morph-token"
if [ -f "$TOKEN_FILE" ]; then
  echo -e "${YELLOW}→${NC} ~/.morph-token already exists, skipping"
else
  # Read STATIC_TOKEN from the relay .env we just wrote (or already existed)
  CLI_TOKEN=$(grep '^STATIC_TOKEN=' "$MORPH_DIR/relay/.env" | cut -d= -f2)
  echo "$CLI_TOKEN" > "$TOKEN_FILE"
  chmod 600 "$TOKEN_FILE"
  echo -e "${GREEN}✓${NC} Generated ~/.morph-token"
fi

echo ""

# ── 4. Symlink CLI ──
chmod +x "$MORPH_DIR/cli/morph-claude.mjs"
SYMLINK_TARGET="/usr/local/bin/morph-claude"
if [ -L "$SYMLINK_TARGET" ] || [ -f "$SYMLINK_TARGET" ]; then
  echo -e "${YELLOW}→${NC} $SYMLINK_TARGET already exists, updating"
  rm -f "$SYMLINK_TARGET"
fi
ln -s "$MORPH_DIR/cli/morph-claude.mjs" "$SYMLINK_TARGET" 2>/dev/null || {
  echo -e "${YELLOW}→${NC} Need sudo for /usr/local/bin symlink"
  sudo ln -sf "$MORPH_DIR/cli/morph-claude.mjs" "$SYMLINK_TARGET"
}
echo -e "${GREEN}✓${NC} morph-claude available in PATH"
echo ""

# ── 5. PM2 setup ──
if ! command -v pm2 &>/dev/null; then
  echo "Installing PM2..."
  npm install -g pm2 --no-audit --no-fund --loglevel=error
fi

# Ensure data directory exists for SQLite
mkdir -p "$MORPH_DIR/relay/data"

# Stop old processes if any
pm2 delete morph-relay morph-worker-mac 2>/dev/null || true

# Start
pm2 start "$MORPH_DIR/relay/ecosystem.config.cjs"
pm2 save --force

echo ""

# ── 6. Auto-start on boot ──
echo "Setting up auto-start on boot..."
pm2 startup 2>/dev/null | grep 'sudo' | bash 2>/dev/null || {
  echo -e "${YELLOW}→${NC} Run 'pm2 startup' manually if you want auto-start on boot"
}

echo ""

# ── Done ──
LOCAL_IP=$(ipconfig getifaddr en0 2>/dev/null || echo "localhost")
echo -e "${GREEN}═══════════════════════════════════════${NC}"
echo -e "${GREEN}  Morph installed!${NC}"
echo -e "${GREEN}═══════════════════════════════════════${NC}"
echo ""
echo -e "  Phone:    ${GREEN}http://$LOCAL_IP:3001${NC}"
echo -e "  Terminal: run ${GREEN}morph-claude${NC} instead of ${GREEN}claude${NC}"
echo ""
echo "  Tip: Open the Phone URL on your mobile browser."
echo "       For remote access, set up Cloudflare Tunnel or ngrok."
echo ""
