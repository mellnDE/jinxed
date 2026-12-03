import { isIP } from 'node:net';

/**
 * Egress policy (spec §9, ADR-0006): deny by default. A request may only go to an explicitly allowlisted host/port
 * over HTTPS, and EVERY resolved address must be public — private, loopback, link-local (incl. the cloud metadata
 * address 169.254.169.254), CGNAT, multicast, reserved, unique-local IPv6 (fc00::/7 ⊃ fd00::/8), ::1, ::,
 * IPv4-mapped/compatible IPv6 and NAT64 are blocked. Hostnames are parsed with the WHATWG URL parser, so decimal
 * (2130706433), octal (0177.0.0.1), hex (0x7f.1) and short (127.1) IPv4 forms are normalized before the check.
 *
 * DNS rebinding: `guardedLookup` is used as the connect-time `lookup` of the socket, i.e. the address that is actually
 * connected to is re-resolved and re-checked at connect time — a first "public" answer does not authorize a later
 * private one.
 */
export class EgressDenied extends Error {
  override name = 'EgressDenied';
  constructor(readonly reason: string) {
    super(`egress denied: ${reason}`);
  }
}

export interface EgressRule {
  /** Exact lowercase hostname (no wildcards). */
  host: string;
  ports?: readonly number[];
}

export type Resolver = (host: string) => Promise<{ address: string; family: 4 | 6 }[]>;

const v4ToInt = (ip: string): number =>
  ip.split('.').reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;

const V4_BLOCKED: readonly [string, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.31.196.0', 24], // AS112-v4
  ['192.52.193.0', 24], // AMT
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['192.175.48.0', 24], // AS112 direct delegation
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

function v4Blocked(ip: string): boolean {
  const n = v4ToInt(ip);
  return V4_BLOCKED.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (n & mask) >>> 0 === (v4ToInt(base) & mask) >>> 0;
  });
}

/** Expands an IPv6 address to 8 groups (handles ::, embedded IPv4). */
function v6Groups(ip: string): number[] {
  let addr = ip.toLowerCase().replace(/^\[|\]$/g, '');
  const pct = addr.indexOf('%');
  if (pct >= 0) addr = addr.slice(0, pct);
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(addr);
  if (v4) {
    const n = v4ToInt(v4[1]!);
    addr =
      addr.slice(0, -v4[1]!.length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head, tail] = addr.includes('::') ? addr.split('::') : [addr, undefined];
  const h = head ? head.split(':').filter((x) => x !== '') : [];
  const t = tail !== undefined && tail !== '' ? tail.split(':') : [];
  const fill = tail !== undefined ? 8 - h.length - t.length : 0;
  const groups = [...h, ...Array(Math.max(fill, 0)).fill('0'), ...t].map((g) => parseInt(g, 16));
  if (groups.length !== 8 || groups.some((g) => Number.isNaN(g) || g < 0 || g > 0xffff)) {
    throw new EgressDenied('INVALID_ADDRESS');
  }
  return groups;
}

function v6Blocked(ip: string): boolean {
  const g = v6Groups(ip);
  const allZeroUpTo = (n: number) => g.slice(0, n).every((x) => x === 0);
  // Only global unicast (2000::/3) can be public at all; everything else (::/8 incl. mapped/translated/compatible,
  // 64:ff9b::/96 + 64:ff9b:1::/48 NAT64, 100::/64 discard, fc00::/7, fe80::/10, ff00::/8, …) is blocked.
  if ((g[0]! & 0xe000) !== 0x2000) return true;
  if (g[0] === 0x2001 && g[1]! < 0x0200) return true; // 2001::/23 IETF protocol assignments (Teredo, ORCHID, …)
  if ((g[0]! & 0xfff0) === 0x3ff0) return true; // 3fff::/20 documentation (RFC 9637)
  if (g[0] === 0x5f00) return true; // 5f00::/16 SRv6 SIDs
  if (allZeroUpTo(4) && g[4] === 0xffff && g[5] === 0) return true; // ::ffff:0:0:0/96 IPv4-translated
  if (g.every((x) => x === 0)) return true; // ::
  if (allZeroUpTo(7) && g[7] === 1) return true; // ::1
  if (allZeroUpTo(5) && g[5] === 0xffff) return true; // ::ffff:0:0/96 IPv4-mapped
  if (allZeroUpTo(6)) return true; // ::/96 IPv4-compatible (deprecated)
  if (g[0] === 0x64 && g[1] === 0xff9b) return true; // 64:ff9b::/96 NAT64
  if ((g[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local (⊃ fd00::/8)
  if ((g[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0]! & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((g[0]! & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  if (g[0] === 0x2002) return true; // 6to4 (embeds arbitrary IPv4)
  if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo
  return false;
}

/** True for every address that must never be reached from a sandbox. Unknown formats are blocked. */
export function isBlockedAddress(ip: string): boolean {
  const kind = isIP(ip.replace(/^\[|\]$/g, '').split('%')[0]!);
  if (kind === 4) return v4Blocked(ip);
  if (kind === 6) return v6Blocked(ip);
  return true;
}

export class EgressPolicy {
  readonly #rules: ReadonlyMap<string, readonly number[]>;
  constructor(rules: readonly EgressRule[]) {
    const m = new Map<string, readonly number[]>();
    for (const r of rules) {
      if (!/^[a-z0-9]([a-z0-9-]{0,62}\.)*[a-z0-9-]{1,63}$/.test(r.host) && isIP(r.host) === 0) {
        throw new Error(`invalid egress rule host: ${r.host}`);
      }
      m.set(r.host, r.ports ?? [443]);
    }
    this.#rules = m;
  }

  /** Static check of a URL (scheme, credentials, host allowlist, port, IP literal). Returns host + port. */
  checkUrl(raw: string): { host: string; port: number } {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      throw new EgressDenied('INVALID_URL');
    }
    if (u.protocol !== 'https:') throw new EgressDenied('SCHEME_NOT_ALLOWED');
    if (u.username || u.password) throw new EgressDenied('CREDENTIALS_IN_URL');
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    const port = u.port ? Number(u.port) : 443;
    const literal = host.replace(/^\[|\]$/g, '');
    if (isIP(literal) !== 0 && isBlockedAddress(literal)) throw new EgressDenied('BLOCKED_ADDRESS');
    const ports = this.#rules.get(host);
    if (!ports) throw new EgressDenied('HOST_NOT_ALLOWLISTED');
    if (!ports.includes(port)) throw new EgressDenied('PORT_NOT_ALLOWED');
    return { host, port };
  }

  /** Resolves and checks ALL addresses (any blocked address denies the whole request). */
  async resolveChecked(host: string, resolver: Resolver) {
    if (!this.#rules.has(host)) throw new EgressDenied('HOST_NOT_ALLOWLISTED');
    if (isIP(host) !== 0) {
      if (isBlockedAddress(host)) throw new EgressDenied('BLOCKED_ADDRESS');
      return [{ address: host, family: (isIP(host) === 6 ? 6 : 4) as 4 | 6 }];
    }
    const addrs = await resolver(host);
    if (addrs.length === 0) throw new EgressDenied('NO_ADDRESS');
    if (addrs.some((a) => isBlockedAddress(a.address))) throw new EgressDenied('BLOCKED_ADDRESS');
    return addrs;
  }

  /**
   * A `lookup` for net/tls/http agents: re-resolves at connect time and refuses blocked answers (DNS rebinding).
   * Signature-compatible with dns.lookup's callback form as used by net.connect.
   */
  guardedLookup(resolver: Resolver) {
    return (
      hostname: string,
      options: unknown,
      callback: (
        err: Error | null,
        address?: string | { address: string; family: number }[],
        family?: number,
      ) => void,
    ) => {
      const all =
        typeof options === 'object' && options !== null && (options as { all?: boolean }).all;
      this.resolveChecked(hostname.toLowerCase(), resolver).then(
        (addrs) =>
          all ? callback(null, addrs) : callback(null, addrs[0]!.address, addrs[0]!.family),
        (err: Error) => callback(err),
      );
    };
  }
}
