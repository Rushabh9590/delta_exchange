
#!/bin/bash
set -Eeuo pipefail

CURRENT_USER="$(whoami)"
HOME_DIR="$HOME"
APP_DIR="${APP_DIR:-$HOME_DIR/delta_exchange}"
LOG_DIR="$APP_DIR/logs"

PY_LOG="$LOG_DIR/python.log"
TUNNEL_LOG="$LOG_DIR/tunnel.log"
STARTUP_LOG="$LOG_DIR/startup.log"
LATEST_URL="$LOG_DIR/latest_tunnel_url.txt"
URL_HISTORY="$LOG_DIR/tunnel_urls.log"

PORT=5000
APP_URL="http://127.0.0.1:${PORT}/"

mkdir -p "$LOG_DIR"

log() {
    echo "[$(date '+%F %T')] $*" | tee -a "$STARTUP_LOG"
}

http_healthy() {
    curl -fsS --max-time 3 "$APP_URL" >/dev/null 2>&1
}

log "Starting application for: $CURRENT_USER"
log "Home directory: $HOME_DIR"
log "Application directory: $APP_DIR"

for cmd in tmux cloudflared curl ss; do
    command -v "$cmd" >/dev/null 2>&1 || {
        log "ERROR: $cmd is missing"
        exit 1
    }
done

[[ -f "$APP_DIR/server.py" ]] || {
    log "ERROR: server.py not found"
    exit 1
}

[[ -f "$APP_DIR/venv/bin/activate" ]] || {
    log "ERROR: Python virtual environment missing"
    exit 1
}

# 1. Check if application is already healthy.
if http_healthy; then
    log "Existing Python application is healthy."
    log "Not starting another Python process."

elif tmux has-session -t pyserver 2>/dev/null; then
    log "Python tmux session exists. Waiting for HTTP health."

else
    # Never kill a process occupying the application port.
    if ss -lntH '( sport = :5000 )' | grep -q .; then
        log "Port 5000 is occupied, but HTTP is not healthy."
        log "Refusing to start a duplicate application."
        exit 1
    fi

    log "Starting Python in tmux."

    tmux new-session -d -s pyserver \
      "bash -lc 'cd \"$APP_DIR\" && source \"$APP_DIR/venv/bin/activate\" && exec python3 -u server.py >> \"$PY_LOG\" 2>&1'"
fi

# 2. Wait up to 60 seconds for HTTP response.
APP_READY=false

for i in $(seq 1 30); do
    if http_healthy; then
        APP_READY=true
        break
    fi

    if ! tmux has-session -t pyserver 2>/dev/null; then
        log "Python tmux session exited unexpectedly."
        break
    fi

    log "Waiting for Python HTTP server... ($i/30)"
    sleep 2
done

if [[ "$APP_READY" != true ]]; then
    log "ERROR: Python application failed health check."
    log "Python log: $PY_LOG"
    exit 1
fi

log "SUCCESS: Python application responding on port $PORT."

# 3. Start Cloudflare only if not already running.
if ! tmux has-session -t cloudflare 2>/dev/null; then

    : > "$LATEST_URL"

    tmux new-session -d -s cloudflare \
      "bash -lc 'set -o pipefail; cloudflared tunnel --url http://127.0.0.1:$PORT 2>&1 | while IFS= read -r line; do printf \"%s\n\" \"\$line\" | tee -a \"$TUNNEL_LOG\"; if [[ \"\$line\" =~ (https://[a-zA-Z0-9-]+\\.trycloudflare\\.com) ]]; then url=\"\${BASH_REMATCH[1]}\"; printf \"%s\n\" \"\$url\" > \"$LATEST_URL\"; printf \"[%s] %s\n\" \"\$(date \"+%F %T\")\" \"\$url\" >> \"$URL_HISTORY\"; fi; done'"

    log "Cloudflare Tunnel started."

else
    log "Existing Cloudflare Tunnel preserved."
fi

# 4. Wait for URL only if it is not already available.
for i in $(seq 1 30); do
    if [[ -s "$LATEST_URL" ]] &&
       grep -q 'https://.*trycloudflare.com' "$LATEST_URL"; then
        break
    fi
    sleep 2
done

# 5. Preserve existing Telegram URL notification.
if [[ -s "$LATEST_URL" ]] &&
   [[ -f "$APP_DIR/telegram_url_monitor.sh" ]]; then

    bash "$APP_DIR/telegram_url_monitor.sh"

else
    log "Tunnel URL or Telegram monitor unavailable."
fi

log "Startup checks completed."


echo
echo "Python HTTP status:"

HTTP_OK=false

for attempt in $(seq 1 5); do
    if HTTP_CODE=$(curl -fsS -o /dev/null -w "%{http_code}" --max-time 10 "$APP_URL"); then
        echo "Application HTTP status: $HTTP_CODE"
        HTTP_OK=true
        break
    fi

    log "Final health check attempt $attempt failed. Retrying..."
    sleep 2
done

if [[ "$HTTP_OK" != true ]]; then
    log "ERROR: Final application health check failed after 5 attempts."
    exit 1
fi

echo
tmux ls

echo "Latest URL:"
cat "$LATEST_URL" 2>/dev/null || true
