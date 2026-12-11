import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { BlockList, isIP } from 'node:net';

/**
 * SSRF guard for webhooks (PLAN §10): a project owner chooses the URL, so it must not reach the
 * server's own network (metadata services, databases, admin panels) unless the operator allows
 * it. The check runs on the addresses the connection actually uses (custom `lookup`), so DNS
 * rebinding between a check and the connect is not possible.
 */
const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, cloud metadata (169.254.169.254)
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
] as const) {
  blocked.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96], // NAT64: embeds IPv4
  ['100::', 64],
  ['2001:db8::', 32],
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
] as const) {
  blocked.addSubnet(net, prefix, 'ipv6');
}

/** True for loopback, private, link-local, reserved and multicast addresses. */
export function isBlockedAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return blocked.check(ip, 'ipv4');
  if (family !== 6) return true; // not an address: refuse
  // IPv4-mapped (::ffff:10.0.0.1, also written ::ffff:a00:1) and IPv4-compatible forms.
  const mapped = /^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped?.[1]) return blocked.check(mapped[1], 'ipv4');
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
  if (hex?.[1] && hex[2]) {
    const n = (parseInt(hex[1], 16) << 16) | parseInt(hex[2], 16);
    const v4 = [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.');
    return blocked.check(v4, 'ipv4');
  }
  return blocked.check(ip, 'ipv6');
}

export interface SsrfPolicy {
  allowPrivate: boolean;
  /** Host names exempt from the guard (lowercase). */
  allowedHosts: readonly string[];
}

export class SsrfError extends Error {
  constructor(host: string, address: string) {
    super(`blocked: ${host} resolves to a private or reserved address (${address})`);
    this.name = 'SsrfError';
  }
}

export const hostExempt = (host: string, p: SsrfPolicy): boolean =>
  p.allowPrivate || p.allowedHosts.includes(host.toLowerCase().replace(/^\[|\]$/g, ''));

/** Throws for an IP literal the policy forbids (Node skips `lookup` for literals). */
export function checkLiteral(host: string, p: SsrfPolicy): void {
  const bare = host.replace(/^\[|\]$/g, '');
  if (isIP(bare) !== 0 && !hostExempt(host, p) && isBlockedAddress(bare)) {
    throw new SsrfError(host, bare);
  }
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

/** A `lookup` for http.request that refuses blocked addresses. */
export function guardedLookup(p: SsrfPolicy) {
  return (hostname: string, options: { all?: boolean }, callback: LookupCallback): void => {
    dnsLookup(hostname, { all: true }, (err, addresses) => {
      if (err) {
        callback(err, []);
        return;
      }
      if (!hostExempt(hostname, p)) {
        const bad = addresses.find((a) => isBlockedAddress(a.address));
        if (bad) {
          callback(new SsrfError(hostname, bad.address), []);
          return;
        }
      }
      if (options.all) callback(null, addresses);
      else {
        const first = addresses[0];
        if (!first) callback(new Error(`no address for ${hostname}`), []);
        else callback(null, first.address, first.family);
      }
    });
  };
}
