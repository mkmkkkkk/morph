.PHONY: install start stop restart status logs update uninstall

install:
	@bash scripts/install.sh

start:
	pm2 start relay/ecosystem.config.cjs
	@pm2 status

stop:
	pm2 stop morph-relay morph-worker-mac
	@pm2 status

restart:
	pm2 restart morph-relay morph-worker-mac
	@pm2 status

status:
	@pm2 status

logs:
	pm2 logs morph-relay morph-worker-mac --lines 50

update:
	git pull
	@for dir in relay worker cli; do \
		echo "npm install in $$dir/"; \
		(cd $$dir && npm install --no-audit --no-fund --loglevel=error); \
	done
	pm2 restart morph-relay morph-worker-mac
	@echo "Updated and restarted"

uninstall:
	pm2 stop morph-relay morph-worker-mac 2>/dev/null || true
	pm2 delete morph-relay morph-worker-mac 2>/dev/null || true
	pm2 save --force
	rm -f /usr/local/bin/morph-claude 2>/dev/null || sudo rm -f /usr/local/bin/morph-claude
	@echo "Morph uninstalled. Config files (relay/.env, worker/.env, ~/.morph-token) preserved."
