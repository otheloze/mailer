#!/usr/bin/env bash
# One-time (re-runnable) base setup for the MYMAILMARKET EC2 server, Ubuntu 24.04.
# Run as root from a directory that also holds nginx.conf and mymailmarket.service.
set -Eeuo pipefail
cd "$(dirname "$0")"
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a
APT="apt-get -y -q -o DPkg::Lock::Timeout=300 -o Dpkg::Options::=--force-confold"

echo "==> Swap (2 GB, so a build cannot run the server out of memory)"
if ! swapon --show | grep -q /swapfile; then
  [ -f /swapfile ] || { fallocate -l 2G /swapfile; chmod 600 /swapfile; mkswap /swapfile; }
  swapon /swapfile
fi
grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
echo 'vm.swappiness=10' > /etc/sysctl.d/90-mymailmarket.conf
sysctl -q -p /etc/sysctl.d/90-mymailmarket.conf

echo "==> Packages"
install -d -m 755 /etc/apt/keyrings
curl -fsSL https://deb.nodesource.com/gpgkey/nodesource.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
$APT update
$APT upgrade
$APT install nodejs nginx certbot fail2ban unattended-upgrades

echo "==> App user and folders"
id mymailmarket >/dev/null 2>&1 || useradd --system --home-dir /srv/mymailmarket --shell /usr/sbin/nologin mymailmarket
install -d -o root -g mymailmarket -m 750 /etc/mymailmarket
install -d -o mymailmarket -g mymailmarket -m 755 /srv/mymailmarket /srv/mymailmarket/releases

echo "==> SSH: keys only"
printf 'PasswordAuthentication no\nPermitRootLogin no\n' > /etc/ssh/sshd_config.d/10-mymailmarket.conf
sshd -t && systemctl reload ssh

echo "==> Temporary self-signed certificate (replaced by Let's Encrypt before launch)"
install -d -m 700 /etc/ssl/mymailmarket
if [ ! -e /etc/ssl/mymailmarket/fullchain.pem ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 90 -subj "/CN=mymailmarket.com" \
    -addext "subjectAltName=DNS:mymailmarket.com,DNS:www.mymailmarket.com" \
    -keyout /etc/ssl/mymailmarket/privkey.pem -out /etc/ssl/mymailmarket/fullchain.pem 2>/dev/null
fi

echo "==> Nginx and the app service"
install -d /var/www/letsencrypt
install -m 644 nginx.conf /etc/nginx/sites-available/mymailmarket
ln -sfn /etc/nginx/sites-available/mymailmarket /etc/nginx/sites-enabled/mymailmarket
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl enable -q nginx fail2ban && systemctl restart nginx fail2ban
install -m 644 mymailmarket.service /etc/systemd/system/mymailmarket.service
systemctl daemon-reload
systemctl enable -q mymailmarket
install -m 755 worker.sh /usr/local/sbin/mm-worker
install -m 644 mymailmarket-worker.service /etc/systemd/system/mymailmarket-worker.service
systemctl daemon-reload
systemctl enable -q mymailmarket-worker
echo "SETUP COMPLETE node=$(node -v)"
