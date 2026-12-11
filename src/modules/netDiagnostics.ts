import { exec } from 'node:child_process';
import dns from 'node:dns';
import net from 'node:net';
import os from 'node:os';

import logger from './logger';

const STEP_TIMEOUT_MS = 5000;
// Cloudflare's resolver: a bare IP that is always up, so DNS plays no part.
const INTERNET_PROBE_HOST = '1.1.1.1';
const MAX_API_ADDRESSES = 4;

export interface ProbeResult {
  error?: string;
  ms: number;
  ok: boolean;
}

export interface NetDiagnostics {
  apiTcp: Array<{ address: string } & ProbeResult>;
  dns: { addresses: string[] } & ProbeResult;
  // null when no default gateway could be read (non-Windows, or none set).
  gateway: ({ address: string } & ProbeResult) | null;
  host: string;
  internetTcp: ProbeResult;
  localAddresses: string[];
}

export interface NetProbes {
  defaultGateway: () => Promise<null | string>;
  localAddresses: () => string[];
  ping: (address: string) => Promise<ProbeResult>;
  resolve: (host: string) => Promise<{ addresses: string[] } & ProbeResult>;
  tcp: (address: string, port: number) => Promise<ProbeResult>;
}

const errorLabel = (err: any): string =>
  String(err?.code ?? err?.message ?? err);

const run = (cmd: string): Promise<string> =>
  new Promise((resolve, reject) => {
    exec(cmd, { timeout: STEP_TIMEOUT_MS, windowsHide: true }, (err, stdout) =>
      err ? reject(err) : resolve(String(stdout))
    );
  });

const tcp = (address: string, port: number): Promise<ProbeResult> =>
  new Promise((resolve) => {
    const startedAt = Date.now();
    const socket = net.connect({ host: address, port });
    const done = (error?: string) => {
      socket.destroy();
      resolve({ ok: !error, ms: Date.now() - startedAt, error });
    };

    socket.setTimeout(STEP_TIMEOUT_MS, () => done('TIMEOUT'));
    socket.once('connect', () => done());
    socket.once('error', (err) => done(errorLabel(err)));
  });

const resolve = async (
  host: string
): Promise<{ addresses: string[] } & ProbeResult> => {
  const startedAt = Date.now();
  let timer: NodeJS.Timeout | undefined;

  try {
    // lookup() is getaddrinfo, the resolver fetch itself goes through.
    const found = await Promise.race([
      dns.promises.lookup(host, { all: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('TIMEOUT')), STEP_TIMEOUT_MS);
      }),
    ]);
    return {
      ok: true,
      ms: Date.now() - startedAt,
      addresses: found.map((a) => a.address),
    };
  } catch (err) {
    return {
      ok: false,
      ms: Date.now() - startedAt,
      addresses: [],
      error: errorLabel(err),
    };
  } finally {
    clearTimeout(timer);
  }
};

const localAddresses = (): string[] =>
  Object.values(os.networkInterfaces())
    .flatMap((iface) => iface ?? [])
    .filter((alias) => alias.family === 'IPv4' && !alias.internal)
    .map((alias) => alias.address);

// The first 0.0.0.0/0 row of the route table; "On-link" rows don't match.
export const parseDefaultGateway = (routeTable: string): null | string =>
  /^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+(\d+\.\d+\.\d+\.\d+)\s/m.exec(
    routeTable
  )?.[1] ?? null;

const defaultGateway = async (): Promise<null | string> => {
  if (process.platform !== 'win32') return null;

  try {
    return parseDefaultGateway(await run('route print -4 0.0.0.0'));
  } catch {
    return null;
  }
};

const ping = async (address: string): Promise<ProbeResult> => {
  const startedAt = Date.now();

  try {
    const out = await run(`ping -n 1 -w 1000 ${address}`);

    // Windows ping exits 0 on "Destination host unreachable"; only a real
    // reply carries a TTL.
    return /TTL=/i.test(out)
      ? { ok: true, ms: Date.now() - startedAt }
      : { ok: false, ms: Date.now() - startedAt, error: 'NO_REPLY' };
  } catch {
    return { ok: false, ms: Date.now() - startedAt, error: 'NO_REPLY' };
  }
};

const defaultProbes: NetProbes = {
  defaultGateway,
  localAddresses,
  ping,
  resolve,
  tcp,
};

export const collectNetDiagnostics = async (
  url: string,
  probes: NetProbes = defaultProbes
): Promise<NetDiagnostics> => {
  const { hostname, port, protocol } = new URL(url);
  const apiPort = Number(port) || (protocol === 'http:' ? 80 : 443);

  const [dnsResult, internetTcp, gateway] = await Promise.all([
    probes.resolve(hostname),
    probes.tcp(INTERNET_PROBE_HOST, 443),
    probes
      .defaultGateway()
      .then(async (address) =>
        address ? { address, ...(await probes.ping(address)) } : null
      ),
  ]);
  const apiTcp = await Promise.all(
    dnsResult.addresses.slice(0, MAX_API_ADDRESSES).map(async (address) => ({
      address,
      ...(await probes.tcp(address, apiPort)),
    }))
  );

  return {
    host: hostname,
    localAddresses: probes.localAddresses(),
    gateway,
    dns: dnsResult,
    apiTcp,
    internetTcp,
  };
};

let inFlight = false;

// One line saying where the path to the backend breaks: this PC, the router,
// DNS, the uplink, or only the backend's addresses. Never throws.
export const logNetDiagnostics = async (
  url: string,
  probes: NetProbes = defaultProbes
): Promise<void> => {
  if (inFlight) return;
  inFlight = true;

  try {
    // warn, so the line ships without verbose logs on.
    logger.warn(
      await collectNetDiagnostics(url, probes),
      'network diagnostics'
    );
  } catch (err) {
    logger.debug('network diagnostics failed:', err);
  } finally {
    inFlight = false;
  }
};
