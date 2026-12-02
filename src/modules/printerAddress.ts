/**
 * Finds a network printer again after DHCP gives it a new IP. A successful
 * print records the printer's MAC from the ARP table; when a later print can't
 * reach it, a subnet scan looks for that MAC at another IP. The backend owns the
 * IP: we report the move and only redirect jobs locally until it lands.
 */
import * as fs from 'node:fs';
import logger from './logger';
import scanNetworkForConnections, {
  checkPort,
  isOnLocalSubnet,
  readArpTable,
  subnetOf,
} from './network';
import { hasPendingPrinterJob } from './printerQueue';
import { getSettings } from './settings';

const CACHE_FILE = './printer-macs.json';
// Re-read the ARP table for a printer that keeps printing at most this often.
const LEARN_INTERVAL_MS = 10 * 60_000;
// A printer that is simply off would otherwise cost a scan on every print.
const SEARCH_COOLDOWN_MS = 3 * 60_000;
// Long enough for the backend's new IP to reach every queued job.
const OVERRIDE_TTL_MS = 10 * 60_000;

type Entry = { ip: string; learnedAt: number; mac: string };
type Reporter = (move: {
  mac: string;
  newIp: string;
  oldIp: string;
  printerId: string;
}) => Promise<boolean | null>;

let cache: null | Record<string, Entry> = null;
const lastLearn = new Map<string, number>();
const lastFailedSearch = new Map<string, number>();
const searches = new Map<string, Promise<null | string>>();
const subnetScans = new Map<string, Promise<unknown>>();
const overrides = new Map<
  string,
  { expiry: number; ip: string; printerId: string }
>();
let reporter: null | Reporter = null;

export function setPrinterAddressReporter(fn: Reporter): void {
  reporter = fn;
}

function loadCache(): Record<string, Entry> {
  if (cache) return cache;
  try {
    const parsed = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    cache = parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    cache = {};
  }
  return cache!;
}

function saveCache(): void {
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cache ?? {}, null, 2));
  } catch (err) {
    logger.warn('Could not save printer MAC cache:', err);
  }
}

// The configured printer at this IP, only when exactly one printer uses it.
function printerIdAt(ip: string): null | string {
  const matches = getSettings().printers.filter((p) => p.ip === ip && p.id);
  const [only] = matches;
  return matches.length === 1 && only ? String(only.id) : null;
}

/**
 * Where a job addressed to `ip` should go right now. A redirect only holds
 * while the moved printer is still the one configured at `ip`.
 */
export function resolvePrinterIp(ip: string): string {
  const override = overrides.get(ip);

  if (!override) return ip;

  if (override.expiry < Date.now() || printerIdAt(ip) !== override.printerId) {
    overrides.delete(ip);
    return ip;
  }
  return override.ip;
}

const configuredIps = (): Set<string> =>
  new Set(
    getSettings()
      .printers.map((p) => p.ip)
      .filter(Boolean) as string[]
  );

/** After a successful print to `ip`: remember which MAC answers there. */
export async function learnPrinterMac(ip: string): Promise<void> {
  try {
    const printerId = printerIdAt(ip);

    if (!printerId || !isOnLocalSubnet(ip)) return;

    if (Date.now() - (lastLearn.get(ip) ?? 0) < LEARN_INTERVAL_MS) return;
    lastLearn.set(ip, Date.now());

    const table = await readArpTable();
    const mac = table.get(ip);

    if (!mac) return;
    // A MAC answering for several IPs is a router or a Wi-Fi extender rewriting
    // MACs, not the printer itself: matching on it could pick the wrong device.
    const sharers = [...table.values()].filter((m) => m === mac).length;

    if (sharers > 1) {
      logger.warn(
        `Not learning MAC ${mac} for printer at ${ip}: ${sharers} IPs share it`
      );
      return;
    }

    const entries = loadCache();
    const before = entries[printerId];

    if (before?.mac === mac && before.ip === ip) {
      before.learnedAt = Date.now();
    } else {
      entries[printerId] = { ip, learnedAt: Date.now(), mac };
      logger.info(`Learned MAC ${mac} for printer ${printerId} at ${ip}`);
    }
    saveCache();
  } catch (err) {
    logger.warn(`Learning the MAC of printer at ${ip} failed:`, err);
  }
}

// One scan per subnet at a time, however many printers went missing at once.
// Printers busy printing are not probed: a probe can steal their connection.
function scanSubnet(subnet: string): Promise<unknown> {
  let scan = subnetScans.get(subnet);

  if (!scan) {
    scan = scanNetworkForConnections(subnet, [9100], hasPendingPrinterJob)
      .catch((err) => logger.warn(`Scanning ${subnet}.0/24 failed:`, err))
      .finally(() => subnetScans.delete(subnet));
    subnetScans.set(subnet, scan);
  }
  return scan;
}

async function searchByMac(oldIp: string, mac: string): Promise<null | string> {
  await scanSubnet(subnetOf(oldIp));
  const table = await readArpTable();
  const candidates = [...table.entries()]
    .filter(([ip, m]) => m === mac && ip !== oldIp)
    .map(([ip]) => ip)
    .filter((ip) => subnetOf(ip) === subnetOf(oldIp));
  const [newIp] = candidates;
  const taken = configuredIps();

  // An IP another configured printer uses means the MAC is not this printer's
  // alone (an extender rewriting MACs): printing there hits the wrong printer.
  if (candidates.some((ip) => taken.has(ip))) {
    logger.warn(
      `Printer MAC ${mac} (was ${oldIp}) answers at a configured printer's IP: ${candidates.join(', ')}`
    );
    return null;
  }

  if (candidates.length !== 1 || !newIp) {
    logger.warn(
      `Printer MAC ${mac} (was ${oldIp}) found at ${candidates.length} other IPs: ${candidates.join(', ') || 'none'}`
    );
    return null;
  }
  const { open } = await checkPort(newIp, 9100);

  if (!open) {
    logger.warn(`Printer MAC ${mac} is at ${newIp}, but port 9100 is closed`);
    return null;
  }
  return newIp;
}

/**
 * After a print to `oldIp` found the printer unreachable: its new IP if a scan
 * finds its MAC at exactly one other address, else null. One search per
 * printer at a time, and none again for a while after one finds nothing.
 */
export async function findMovedPrinter(oldIp: string): Promise<null | string> {
  const printerId = printerIdAt(oldIp);

  if (!printerId || !isOnLocalSubnet(oldIp)) return null;
  const entry = loadCache()[printerId];

  // Learned at another IP: the printer was re-pointed since, so its MAC may
  // belong to a different device now.
  if (!entry || entry.ip !== oldIp) return null;

  if (Date.now() - (lastFailedSearch.get(printerId) ?? 0) < SEARCH_COOLDOWN_MS)
    return null;

  let search = searches.get(printerId);

  if (!search) {
    logger.info(
      `Printer ${printerId} unreachable at ${oldIp}; looking for MAC ${entry.mac}`
    );
    search = searchByMac(oldIp, entry.mac)
      .catch((err) => {
        logger.warn(`Searching for printer ${printerId} failed:`, err);
        return null;
      })
      .then((ip) => {
        if (!ip) lastFailedSearch.set(printerId, Date.now());
        return ip;
      })
      .finally(() => searches.delete(printerId));
    searches.set(printerId, search);
  }
  return search;
}

/** The retry at the found IP failed too: don't search again for a while. */
export function noteMoveRetryFailed(oldIp: string): void {
  const printerId = printerIdAt(oldIp);

  if (printerId) lastFailedSearch.set(printerId, Date.now());
}

/**
 * A retry at `newIp` printed: send later jobs for `oldIp` there and ask the
 * backend to move the printer, which ships the new IP on the next poll.
 */
export async function confirmPrinterMove(
  oldIp: string,
  newIp: string
): Promise<void> {
  const printerId = printerIdAt(oldIp);
  const entries = loadCache();
  const entry = printerId ? entries[printerId] : undefined;

  if (!printerId || !entry) return;

  overrides.set(oldIp, {
    expiry: Date.now() + OVERRIDE_TTL_MS,
    ip: newIp,
    printerId,
  });
  entries[printerId] = { ...entry, ip: newIp, learnedAt: Date.now() };
  saveCache();
  logger.info(`Printer ${printerId} moved from ${oldIp} to ${newIp}`);

  if (!reporter) return;
  try {
    const updated = await reporter({
      mac: entry.mac,
      newIp,
      oldIp,
      printerId,
    });

    if (updated === false) {
      // The backend kept another IP (edited meanwhile): it wins.
      overrides.delete(oldIp);
      entries[printerId] = entry;
      saveCache();
      logger.warn(`Backend refused moving printer ${printerId} to ${newIp}`);
    }
  } catch (err) {
    logger.warn(`Reporting printer ${printerId} move failed:`, err);
  }
}

export function resetPrinterAddressForTests(): void {
  cache = {};
  lastLearn.clear();
  lastFailedSearch.clear();
  searches.clear();
  subnetScans.clear();
  overrides.clear();
  reporter = null;
}
