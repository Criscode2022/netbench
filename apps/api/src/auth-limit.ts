import { Injectable, Logger } from '@nestjs/common';
import { BlockList, isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';
import { RateLimitException } from './sim.service.ts';

/** https://www.cloudflare.com/ips-v4 and /ips-v6, read 2026-12-23. */
const CLOUDFLARE_RANGES = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18',
  '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32',
];
const cloudflare = new BlockList();
for (const range of CLOUDFLARE_RANGES) {
  const [net, bits] = range.split('/');
  cloudflare.addSubnet(net, Number(bits), isIP(net) === 6 ? 'ipv6' : 'ipv4');
}

/** Names Cloudflare may put in CF-Worker for the worker in front of this API. All of them belong to the owner. */
const OWN_WORKERS = new Set(['cristiancode.dev', 'netbench-api.cristiancode.dev', 'hp-netbench-api.pages.dev']);

const logger = new Logger('AuthLimit');
const reported = new Set<string>();
/** Says once per process which way sign-ins arrive. Never logs an address. */
function report(line: string): void {
  if (reported.has(line) || reported.size >= 20) return;
  reported.add(line);
  logger.log(line);
}

function one(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value) ?? '';
}

function isCloudflare(ip: string): boolean {
  const v = isIP(ip);
  return v !== 0 && cloudflare.check(ip, v === 6 ? 'ipv6' : 'ipv4');
}

/** One home or phone usually gets a whole IPv6 /64, so its addresses count as one. */
function bucket(ip: string): string {
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return mapped[1];
  if (isIP(ip) !== 6) return ip;
  const [head, tail] = ip.toLowerCase().split('%')[0].split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

/**
 * The visitor's address, from headers the visitor cannot choose.
 *
 * Production is Cloudflare (a Pages worker) → Tailscale Funnel → the hosting platform → this process, which listens on
 * 127.0.0.1. Funnel replaces X-Forwarded-For with the address that connected to it. Anyone can call Funnel directly with
 * a made-up CF-Connecting-IP, and any Cloudflare customer's worker can set one too, so that header counts only when the
 * connection came from Cloudflare and Cloudflare says it was our worker (CF-Worker). Otherwise the connecting address does.
 */
export function clientAddress(req: Pick<IncomingMessage, 'headers' | 'socket'>): string {
  const socket = req.socket.remoteAddress ?? '';
  const local = socket === '::1' || /^(::ffff:)?127\./.test(socket);
  const forwarded = one(req.headers['x-forwarded-for']).split(',').pop()!.trim();
  const peer = local && isIP(forwarded) ? forwarded : socket;
  if (!isCloudflare(peer)) {
    report(peer === socket ? 'sign-in counted by socket address' : 'sign-in counted by the address Funnel saw');
    return bucket(peer);
  }
  const worker = one(req.headers['cf-worker']).toLowerCase();
  const visitor = one(req.headers['cf-connecting-ip']).trim();
  if (OWN_WORKERS.has(worker) && isIP(visitor)) {
    report(`sign-in counted by the visitor address from our worker (${worker})`);
    return bucket(visitor);
  }
  report(`sign-in from Cloudflare but not from our worker (CF-Worker: ${JSON.stringify(worker.slice(0, 80))}), counted by the Cloudflare address`);
  return bucket(peer);
}

/** Per address. Sign-in counts wrong passwords only; a classroom behind one address can still register. */
const LIMITS = {
  login: { max: 10, windowMs: 15 * 60_000, what: 'wrong sign-in attempts' },
  register: { max: 30, windowMs: 60 * 60_000, what: 'new accounts' },
} as const;
const MAX_KEYS = 10_000;

@Injectable()
export class AuthLimiter {
  private readonly hits = new Map<string, number[]>();

  /** Counts one attempt or throws a 429 with Retry-After. The returned function gives the attempt back. */
  take(kind: keyof typeof LIMITS, address: string): () => void {
    const { max, windowMs, what } = LIMITS[kind];
    const now = Date.now();
    const key = `${kind} ${address}`;
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= max) {
      const retryIn = Math.max(1, Math.ceil((windowMs - (now - recent[0])) / 1000));
      throw new RateLimitException(`too many ${what} from this address: try again in ${Math.ceil(retryIn / 60)} min`, retryIn);
    }
    recent.push(now);
    // Re-inserted last, so the oldest entries are dropped first when the map is full.
    this.hits.delete(key);
    if (this.hits.size >= MAX_KEYS) this.hits.delete(this.hits.keys().next().value!);
    this.hits.set(key, recent);
    return () => {
      const list = this.hits.get(key);
      const i = list?.indexOf(now) ?? -1;
      if (i >= 0) list!.splice(i, 1);
      if (list && !list.length) this.hits.delete(key);
    };
  }
}
