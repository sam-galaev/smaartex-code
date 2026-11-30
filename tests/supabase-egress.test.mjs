import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const root=new URL('../',import.meta.url);
test('PostgreSQL exception is scoped to the exact pooler and L3K066 clients before generic port allowances',()=>{
  const config=readFileSync(new URL('infra/squid.conf',root),'utf8');
  assert.match(config,/acl supabase_pooler dstdomain -n aws-0-eu-west-1\.pooler\.supabase\.com\n/);
  assert.match(config,/acl supabase_clients src 10\.203\.30\.5\/32 10\.203\.31\.5\/32\n/);
  const blocked=config.indexOf('http_access deny blocked');
  const allow=config.indexOf('http_access allow CONNECT supabase_clients supabase_pooler Postgres_ports');
  const deny=config.indexOf('http_access deny Postgres_ports');
  const generic=config.indexOf('http_access allow CONNECT SSL_ports');
  assert.ok(blocked>=0&&blocked<allow&&allow<deny&&deny<generic);
});
test('host firewall restricts Postgres ports to pooler addresses after special address denies',()=>{
  const config=readFileSync(new URL('scripts/firewall.sh',root),'utf8');
  const rules=config.slice(config.indexOf('-F SMAARTEX-EGRESS'),config.indexOf('-F SMAARTEX-PUBLIC'));
  const blocked=rules.indexOf('--match-set smaartex-egress-block4 dst -j DROP');
  const allow=rules.indexOf('--dports 5432,6543 -m set --match-set smaartex-supabase-pool4 dst -j RETURN');
  assert.ok(blocked>=0&&blocked<allow);
  assert.match(config,/timeout 5 getent ahostsv4 aws-0-eu-west-1\.pooler\.supabase\.com/);
  assert.match(config,/ipset swap "\$name-next" "\$name"/);
});
