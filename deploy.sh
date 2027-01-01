#!/bin/bash
set -Eeuo pipefail

APP_DIR="${APP_DIR:-$HOME/delta_exchange}"
cd "$APP_DIR"

echo "=========================================="
echo "Delta Exchange Production Deployment"
echo "Timestamp: $(date '+%F %T')"
echo "=========================================="

# 1. Pull latest master from git
echo "[1/4] Pulling latest code from origin/master..."
git fetch origin master
git reset --hard origin/master

# 2. Restart systemd service (stop any leftover tmux pyserver if present)
echo "[2/4] Restarting delta-exchange systemd service..."
if tmux has-session -t pyserver 2>/dev/null; then
    tmux kill-session -t pyserver
    echo "Killed legacy pyserver tmux session."
fi

sudo systemctl restart delta-exchange

# 3. Verify service health
echo "[3/4] Checking service status..."
sleep 2
sudo systemctl is-active --quiet delta-exchange && echo "delta-exchange service is ACTIVE."

echo "[4/4] Deployment finished successfully!"
echo "Current Git Commit: $(git rev-parse --short HEAD)"
