import { execFile } from 'node:child_process';
import * as net from 'net';
import * as os from 'os';

import logger from './logger';

function getSubnetFromGateway(): null | string {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        const parts = iface.address.split('.');
        return `${parts[0]}.${parts[1]}.${parts[2]}`;
      }
    }
  }
  return null;
}

const ports = [9100, 515, 631];

// The /24 prefix ("192.168.2") of an IPv4 address.
export function subnetOf(ip: string): string {
  return ip.split('.').slice(0, 3).join('.');
}

// The /24 prefixes this machine has an address on.
export function localSubnets(): string[] {
  const subnets: string[] = [];
  for (const iface of Object.values(os.networkInterfaces())) {
    for (const addr of iface || []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        subnets.push(subnetOf(addr.address));
      }
    }
  }
  return subnets;
}

// Only a printer on one of our own subnets shows its real MAC in the ARP table;
// one behind a router shows the router's.
export function isOnLocalSubnet(ip: string): boolean {
  return localSubnets().includes(subnetOf(ip));
}

const MAC_TOKEN = /\b([0-9a-f]{1,2}(?:[:-][0-9a-f]{1,2}){5})\b/i;
const IPV4_TOKEN = /\b(\d{1,3}(?:\.\d{1,3}){3})\b/;

// "0:a6:2b:49:1c:36" (macOS) and "00-A6-2B-49-1C-36" (Windows) both become
// "00:a6:2b:49:1c:36".
export function normalizeMac(mac: string): string {
  return mac
    .toLowerCase()
    .split(/[:-]/)
    .map((part) => part.padStart(2, '0'))
    .join(':');
}

// IP → MAC from `arp -a` output. Matches tokens, not columns: Windows localizes
// the headers and macOS/Linux use another layout. Drops broadcast/multicast.
export function parseArpTable(output: string): Map<string, string> {
  const table = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const ip = line.match(IPV4_TOKEN)?.[1];
    const mac = line.match(MAC_TOKEN)?.[1];

    if (!ip || !mac) continue;
    const normalized = normalizeMac(mac);

    // The group bit marks broadcast and multicast MACs; all-zero is incomplete.
    if (normalized === '00:00:00:00:00:00') continue;

    if (parseInt(normalized.slice(0, 2), 16) & 1) continue;
    table.set(ip, normalized);
  }
  return table;
}

export async function readArpTable(): Promise<Map<string, string>> {
  const args = process.platform === 'win32' ? ['-a'] : ['-an'];
  const output = await new Promise<string>((resolve) => {
    execFile('arp', args, { timeout: 5000, windowsHide: true }, (err, stdout) =>
      resolve(err ? '' : String(stdout))
    );
  });
  return parseArpTable(output);
}

// Direct TCP connect timeout per candidate port. A reachable printer answers in
// a few ms; an unused IP either refuses instantly or never answers, so keep this
// short — dead hosts dominate a /24 and each one costs a full timeout.
const SCAN_PORT_TIMEOUT_MS = 1000;

// Open at most this many sockets at once. The whole scan (254 IPs × 3 ports =
// 762 connects) must finish well under the backend's round-trip budget — and
// under Heroku's 30s router cap that fronts the GraphQL request. At 128-wide
// with a 1s timeout the worst case is ~6 waves ≈ 6s.
const SCAN_CONCURRENCY = 128;

export async function checkPort(
  ip: string,
  port: number
): Promise<{ ip: string; open: boolean; port: number }> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const done = (open: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ ip, port, open });
    };

    socket.setTimeout(SCAN_PORT_TIMEOUT_MS);
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
    socket.connect(port, ip);
  });
}

// Runs `worker` over `items` with a fixed concurrency cap, preserving order.
async function runPool<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runner = async () => {
    for (let i = next++; i < items.length; i = next++) {
      results[i] = await worker(items[i] as T);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, runner)
  );
  return results;
}

// Scans the local /24 for open printer ports via direct TCP connects. We skip
// ICMP ping on purpose: probing each host with the `ping` package spawns a
// ping.exe subprocess per IP on Windows (254 at once), which is slow enough to
// exceed the router timeout — and many printers ignore ICMP anyway, so a TCP
// connect to the actual port is both faster and a truer "is it a printer" signal.
// The TCP connects also fill the OS ARP table, which printerAddress.ts reads.
export default async function scanNetworkForConnections(
  onlySubnet?: string,
  onlyPorts: number[] = ports,
  skipIp: (ip: string) => boolean = () => false
): Promise<{ ip: string; port: number }[]> {
  const subnet = onlySubnet ?? getSubnetFromGateway();

  if (!subnet) {
    logger.warn(
      '⚠️ No active IPv4 network interface found, skipping network scan'
    );
    return [];
  }

  logger.info(`🔍 Scanning ${subnet}.0/24 for devices...`);

  const targets: { ip: string; port: number }[] = [];
  for (let i = 1; i < 255; i++) {
    if (skipIp(`${subnet}.${i}`)) continue;
    for (const port of onlyPorts) {
      targets.push({ ip: `${subnet}.${i}`, port });
    }
  }

  const portResults = await runPool(targets, SCAN_CONCURRENCY, ({ ip, port }) =>
    checkPort(ip, port)
  );

  const printers: { ip: string; port: number }[] = [];
  for (const result of portResults) {
    if (result.open) {
      printers.push({ ip: result.ip, port: result.port });
      logger.debug(
        `🖨️ Printer (or device) found at ${result.ip}:${result.port}`
      );
    }
  }

  logger.info('✅ Finished scanning! Found printers:', printers);
  return printers;
}
