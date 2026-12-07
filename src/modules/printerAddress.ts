/**
 * Finds a network printer again after DHCP gives it a new IP. The backend owns
 * the printer's IP and MAC: we report the MAC read from the ARP table, and when
 * a print can't reach the printer a subnet scan looks for that MAC elsewhere.
 */
import logger from './logger';
import scanNetworkForConnections, {
  checkPort,
  isOnLocalSubnet,
  readArpTable,
  subnetOf,
} from './network';
import { hasPendingPrinterJob } from './printerQueue';
import { getSettings } from './settings';

// Re-read the ARP table for a printer the backend has no MAC for at most this often.
const LEARN_INTERVAL_MS = 10 * 60_000;
// A printer that is simply off would otherwise cost a scan on every print.
const SEARCH_COOLDOWN_MS = 3 * 60_000;
// Long enough for the backend's new IP to reach every queued job.
const OVERRIDE_TTL_MS = 10 * 60_000;

type MacReporter = (report: {
  ip: string;
  mac: string;
  printerId: string;
}) => Promise<boolean>;
type Reporter = (move: {
  mac: string;
  newIp: string;
  oldIp: string;
  printerId: string;
}) => Promise<boolean | null>;

// Where a search found a printer, with the identity it searched for.
export type PrinterMove = { mac: string; newIp: string; printerId: string };

const lastLearn = new Map<string, number>();
const lastFailedSearch = new Map<string, number>();
const searches = new Map<string, Promise<null | PrinterMove>>();
const subnetScans = new Map<string, Promise<unknown>>();
const overrides = new Map<
  string,
  { expiry: number; ip: string; printerId: string }
>();
// MACs the backend took but whose settings have not come back yet.
const reportedMacs = new Map<string, string>();
let startupCheckDone = false;
let reporter: null | Reporter = null;
let macReporter: MacReporter | null = null;

export function setPrinterAddressReporter(fn: Reporter): void {
  reporter = fn;
}

export function setPrinterMacReporter(fn: MacReporter): void {
  macReporter = fn;
}

// The MAC the backend has for this printer, as shipped in the settings.
function storedMac(printerId: string): string | undefined {
  return getSettings().printers.find((p) => String(p.id) === printerId)?.mac;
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

// The MAC answering at ip in this ARP table, unless several IPs share it: a
// router or a Wi-Fi extender rewriting MACs, not the printer itself.
function ownMacAt(table: Map<string, string>, ip: string): null | string {
  const mac = table.get(ip);

  if (!mac) return null;
  const sharers = [...table.values()].filter((m) => m === mac).length;

  if (sharers > 1) {
    logger.warn(`Not using MAC ${mac} at ${ip}: ${sharers} IPs share it`);
    return null;
  }
  return mac;
}

// Send the backend a MAC that differs from the one it has.
async function reportMac(
  printerId: string,
  ip: string,
  mac: string
): Promise<void> {
  if (!macReporter) return;

  if (storedMac(printerId) === mac || reportedMacs.get(printerId) === mac)
    return;
  try {
    if (await macReporter({ ip, mac, printerId })) {
      reportedMacs.set(printerId, mac);
      logger.info(`Reported MAC ${mac} for printer ${printerId} at ${ip}`);
    } else {
      logger.warn(`Backend refused MAC ${mac} for printer ${printerId}`);
    }
  } catch (err) {
    logger.warn(`Reporting the MAC of printer ${printerId} failed:`, err);
  }
}

/** After a successful print to `ip`: report its MAC if the backend has none. */
export async function learnPrinterMac(ip: string): Promise<void> {
  try {
    const printerId = printerIdAt(ip);

    if (!printerId || storedMac(printerId) || !isOnLocalSubnet(ip)) return;

    if (Date.now() - (lastLearn.get(ip) ?? 0) < LEARN_INTERVAL_MS) return;
    lastLearn.set(ip, Date.now());

    const mac = ownMacAt(await readArpTable(), ip);

    if (mac) await reportMac(printerId, ip, mac);
  } catch (err) {
    logger.warn(`Learning the MAC of printer at ${ip} failed:`, err);
  }
}

// Read and report the MAC of every network printer, or only of those the
// backend has none for. Printers mid-job are not probed.
async function checkPrinterMacs(onlyMissing: boolean): Promise<void> {
  const targets = getSettings()
    .printers.filter((p) => !onlyMissing || (p.id && !p.mac))
    .map((p) => p.ip)
    .filter((ip): ip is string => Boolean(ip))
    .filter(
      (ip, i, all) =>
        all.indexOf(ip) === i &&
        printerIdAt(ip) &&
        isOnLocalSubnet(ip) &&
        !hasPendingPrinterJob(ip)
    );

  if (!targets.length) return;
  // A connect fills the ARP table even when the printer refuses it.
  await Promise.all(targets.map((ip) => checkPort(ip, 9100)));
  const table = await readArpTable();

  for (const ip of targets) {
    const printerId = printerIdAt(ip);
    const mac = ownMacAt(table, ip);

    if (printerId && mac) await reportMac(printerId, ip, mac);
  }
}

// One check at a time, so the startup and settings checks never report twice.
let macChecks: Promise<void> = Promise.resolve();

function queueMacCheck(onlyMissing: boolean, label: string): Promise<void> {
  macChecks = macChecks
    .then(() => checkPrinterMacs(onlyMissing))
    .catch((err) => logger.warn(`Checking printer MACs ${label} failed:`, err));
  return macChecks;
}

/**
 * Once per process: re-read the MAC of every network printer, since a printer
 * swapped at the same IP has another one.
 */
export function checkPrinterMacsOnStartup(): Promise<void> {
  if (startupCheckDone) return macChecks;
  startupCheckDone = true;
  return queueMacCheck(false, 'at startup');
}

/**
 * New settings applied. A printer without a MAC in them is new (often from a
 * scan) or had its IP edited, which drops the MAC: report it without waiting
 * for a print. What was reported before is in the settings now, or was dropped.
 */
export function checkMissingPrinterMacs(): Promise<void> {
  reportedMacs.clear();
  lastLearn.clear();
  return queueMacCheck(true, 'after new settings');
}

/** Scan results with the MAC each one answers with, when it has its own. */
export async function withPrinterMacs<T extends { ip: string }>(
  found: T[]
): Promise<({ mac?: string } & T)[]> {
  if (!found.length) return found;
  try {
    const table = await readArpTable();
    return found.map((f) => {
      const mac = ownMacAt(table, f.ip);
      return mac ? { ...f, mac } : f;
    });
  } catch (err) {
    logger.warn('Reading the MACs of scanned printers failed:', err);
    return found;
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
export async function findMovedPrinter(
  oldIp: string
): Promise<null | PrinterMove> {
  const printerId = printerIdAt(oldIp);

  if (!printerId || !isOnLocalSubnet(oldIp)) return null;
  // The backend drops the MAC when someone changes the IP, so a stored one
  // always belongs to the printer at oldIp.
  const mac = storedMac(printerId);

  if (!mac) return null;

  if (Date.now() - (lastFailedSearch.get(printerId) ?? 0) < SEARCH_COOLDOWN_MS)
    return null;

  let search = searches.get(printerId);

  if (!search) {
    logger.info(
      `Printer ${printerId} unreachable at ${oldIp}; looking for MAC ${mac}`
    );
    search = searchByMac(oldIp, mac)
      .catch((err) => {
        logger.warn(`Searching for printer ${printerId} failed:`, err);
        return null;
      })
      .then((newIp) => {
        if (!newIp) lastFailedSearch.set(printerId, Date.now());
        return newIp ? { mac, newIp, printerId } : null;
      })
      .finally(() => searches.delete(printerId));
    searches.set(printerId, search);
  }
  return search;
}

/**
 * Settings can change while a search or a queue wait runs: a found move only
 * holds while the same printer and MAC are still configured at `oldIp`.
 */
export function isMoveCurrent(oldIp: string, move: PrinterMove): boolean {
  return (
    printerIdAt(oldIp) === move.printerId &&
    storedMac(move.printerId) === move.mac &&
    !configuredIps().has(move.newIp)
  );
}

/** The retry at the found IP failed too: don't search again for a while. */
export function noteMoveRetryFailed(oldIp: string): void {
  const printerId = printerIdAt(oldIp);

  if (printerId) lastFailedSearch.set(printerId, Date.now());
}

/**
 * A retry at the found IP printed: send later jobs for `oldIp` there and ask the
 * backend to move the printer, which ships the new IP on the next poll.
 */
export async function confirmPrinterMove(
  oldIp: string,
  move: PrinterMove
): Promise<void> {
  const { mac, newIp, printerId } = move;

  if (!isMoveCurrent(oldIp, move)) return;

  overrides.set(oldIp, {
    expiry: Date.now() + OVERRIDE_TTL_MS,
    ip: newIp,
    printerId,
  });
  logger.info(`Printer ${printerId} moved from ${oldIp} to ${newIp}`);

  if (!reporter) return;
  try {
    const updated = await reporter({
      mac,
      newIp,
      oldIp,
      printerId,
    });

    if (updated === false) {
      // The backend kept another IP (edited meanwhile): it wins.
      overrides.delete(oldIp);
      logger.warn(`Backend refused moving printer ${printerId} to ${newIp}`);
    }
  } catch (err) {
    logger.warn(`Reporting printer ${printerId} move failed:`, err);
  }
}

export function resetPrinterAddressForTests(): void {
  lastLearn.clear();
  reportedMacs.clear();
  startupCheckDone = false;
  macChecks = Promise.resolve();
  macReporter = null;
  lastFailedSearch.clear();
  searches.clear();
  subnetScans.clear();
  overrides.clear();
  reporter = null;
}
