#!/bin/bash
set -euo pipefail
# Preserve SSH. UFW alone does not protect Docker-published ports.
ufw allow 22/tcp >/dev/null
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw --force enable >/dev/null
iptables -N SMAARTEX-HOST 2>/dev/null || true
iptables -F SMAARTEX-HOST
iptables -A SMAARTEX-HOST -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
iptables -A SMAARTEX-HOST -s 10.203.0.0/16 -j DROP
iptables -A SMAARTEX-HOST -j RETURN
iptables -C INPUT -j SMAARTEX-HOST 2>/dev/null || iptables -I INPUT 1 -j SMAARTEX-HOST
ipset create smaartex-preview hash:ip family inet -exist
for slot in $(seq 0 239); do ipset add smaartex-preview "10.203.$slot.4" -exist; done
iptables -N SMAARTEX-WORKSPACE 2>/dev/null || true
iptables -F SMAARTEX-WORKSPACE
iptables -A SMAARTEX-WORKSPACE -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
# Only the trusted preview container owns .4 (fixed endpoints, CAP_NET_ADMIN/RAW dropped elsewhere).
iptables -A SMAARTEX-WORKSPACE -m set --match-set smaartex-preview src -d 10.203.0.0/16 -p tcp --dport 3000 -j RETURN
# Internal Docker networks enforce peer reachability; these are the only new outbound peer ports.
iptables -A SMAARTEX-WORKSPACE -s 10.203.0.0/16 -p tcp -m multiport --dports 3128,8083 -j RETURN
iptables -A SMAARTEX-WORKSPACE -s 10.203.0.0/16 -j DROP
iptables -A SMAARTEX-WORKSPACE -j RETURN
iptables -C DOCKER-USER -j SMAARTEX-WORKSPACE 2>/dev/null || iptables -I DOCKER-USER 1 -j SMAARTEX-WORKSPACE
# Public HTTPS is opt-in; keep all other externally forwarded Docker ports closed.
iptables -N SMAARTEX-PUBLIC 2>/dev/null || true
iptables -F SMAARTEX-PUBLIC
if grep -qx 'PUBLIC_HTTPS=1' /opt/smaartex-code/infra/.env; then
 ufw allow 80/tcp comment 'Smaartex HTTP redirect' >/dev/null
 ufw allow 443/tcp comment 'Smaartex HTTPS' >/dev/null
 iptables -A SMAARTEX-PUBLIC -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
 for port in 80 443; do
  iptables -A SMAARTEX-PUBLIC -i ens3 -p tcp -m conntrack --ctorigdst 178.162.252.7 --ctorigdstport "$port" -j RETURN
 done
 iptables -A SMAARTEX-PUBLIC -i ens3 -j DROP
fi
iptables -A SMAARTEX-PUBLIC -j RETURN
iptables -C DOCKER-USER -j SMAARTEX-PUBLIC 2>/dev/null || iptables -I DOCKER-USER 1 -j SMAARTEX-PUBLIC
