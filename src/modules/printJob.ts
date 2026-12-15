/**
 * Raw print-job execution.
 *
 * Takes a base64 ESC/POS payload the backend already formatted and sends it to a
 * local printer over TCP (network printers) or a device path (shared/USB/serial
 * printers, e.g. \\localhost\POS-80 on Windows). Drives the long-poll pull
 * client's print path; error classification lives here so every job goes out
 * the same way, per-printer serialization in printerQueue.ts.
 */
import * as net from 'node:net';
import {
  types as PrinterTypes,
  printer as ThermalPrinter,
} from 'node-thermal-printer';
import { isUSBPrinterOnline } from './usbPrinter';
import logger from './logger';
import {
  confirmPrinterMove,
  findMovedPrinter,
  isMoveCurrent,
  learnPrinterMac,
  noteMoveRetryFailed,
  resolvePrinterIp,
} from './printerAddress';
import { enqueuePrinterJob, runOnPrinterQueue } from './printerQueue';

const SOCKET_TIMEOUT = 5000;

// The printer a search ran for is no longer the one configured at that IP.
class StaleMoveError extends Error {}

// Collapse the various ways an unreachable printer fails into a single stable
// code the frontend can translate. EHOSTDOWN/EHOSTUNREACH/ENETUNREACH (host or
// network down), ECONNREFUSED/ECONNRESET (port closed / connection dropped),
// ETIMEDOUT and our own 'Connection timeout' (no response) all mean the same
// thing to the user: the printer can't be reached. Anything else is an
// unexpected printing fault and gets a generic code.
function classifyPrinterError(err: any): string {
  const code: string = err?.code || err?.cause?.code || '';
  const message: string = err?.message || String(err);
  const offlineCodes = [
    'EHOSTDOWN',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'ENETDOWN',
    'ECONNREFUSED',
    'ECONNRESET',
    'ECONNABORTED',
    'ETIMEDOUT',
    'EPIPE',
  ];

  if (
    offlineCodes.includes(code) ||
    /timeout|offline|not found/i.test(message)
  ) {
    return 'PRINTER_OFFLINE';
  }
  return 'PRINTER_ERROR';
}

async function sendToPrinter(
  ip: string,
  port: number,
  data: Buffer
): Promise<void> {
  return new Promise((resolve, reject) => {
    const target = `${ip}:${port || 9100}`;
    const startedAt = Date.now();
    const elapsed = () => `${Date.now() - startedAt}ms`;
    let settled = false;
    const settle = (fn: () => void) => {
      if (!settled) {
        settled = true;
        fn();
      }
    };

    const socket = net.connect({ host: ip, port: port || 9100 }, () => {
      logger.debug(`TCP ${target} connected after ${elapsed()}`);
      socket.write(data, () => {
        logger.debug(
          `TCP ${target} wrote ${data.length} bytes by ${elapsed()}`
        );
        socket.end();
      });
    });
    socket.setTimeout(SOCKET_TIMEOUT);
    socket.on('close', () => {
      logger.debug(`TCP ${target} closed after ${elapsed()}`);
      settle(() => resolve());
    });
    socket.on('error', (err) =>
      settle(() => {
        socket.destroy();
        reject(err);
      })
    );
    socket.on('timeout', () =>
      settle(() => {
        socket.destroy();
        reject(new Error('Connection timeout'));
      })
    );
  });
}

// Local (non-TCP) printers: shared / USB / serial devices addressed by a
// device path in `printerPort` (e.g. \\localhost\POS-80 on Windows, or a
// serial device). The backend already produced the full ESC/POS buffer,
// so this is a pure raw passthrough — node-thermal-printer's File interface
// writes the bytes straight to the device, mirroring the legacy print path.
async function sendToLocalPrinter(
  deviceInterface: string,
  data: Buffer
): Promise<void> {
  // UNC share path (\\host\share): the raw write below silently
  // "succeeds" at the spooler, so verify the printer is actually online
  // before claiming success.
  if (deviceInterface.startsWith('\\\\')) {
    const shareName = deviceInterface.split('\\').pop() || '';
    const online = await isUSBPrinterOnline(shareName);
    logger.debug(`Shared printer ${shareName} online check: ${online}`);

    if (!online) {
      throw new Error(`Printer offline or not found: ${deviceInterface}`);
    }
  }

  const printer = new ThermalPrinter({
    interface: deviceInterface,
    type: PrinterTypes.EPSON,
  });
  await printer.raw(data);
}

// Execute a single raw print job and report its outcome via `reportResult`.
// Drives the long-poll pull path (result reported over HTTP). Fire-and-forget:
// it enqueues onto the per-printer chain and returns; the result flows back
// through the callback.
export function executePrintJob(
  job: {
    data?: unknown;
    jobId?: string;
    printerIp?: string;
    printerPort?: string;
  },
  reportResult: (
    jobId: string,
    status: 'failed' | 'success',
    error?: string
  ) => void
): void {
  const { data, jobId, printerIp, printerPort } = job;

  // A job needs an id, a base64 string payload, and at least one transport
  // target: an IP for TCP printers, or a device path in printerPort for local
  // shared/USB/serial printers. `data` must be a string — a non-string would
  // throw in Buffer.from below and leave the job unacknowledged, so reject it
  // here with a terminal result instead.
  if (
    !jobId ||
    typeof data !== 'string' ||
    !data ||
    (!printerIp && !printerPort)
  ) {
    logger.error('Invalid print job: missing required fields');

    if (jobId) reportResult(jobId, 'failed', 'Missing required fields');
    return;
  }

  const buffer = Buffer.from(data, 'base64');

  // Key the queue by the physical target (ip for TCP, device path for local),
  // after any redirect to a moved printer's new IP; printerQueueKey in
  // printer.ts must match so checkPrinters sees the job.
  const queueKey = (printerIp && resolvePrinterIp(printerIp)) || printerPort!;
  const queuedAt = Date.now();
  enqueuePrinterJob(queueKey, async () => {
    logger.debug(
      `Print job ${jobId} waited ${Date.now() - queuedAt}ms in the ${queueKey} queue`
    );
    let target: string;
    let dispatch: Promise<unknown>;
    // A printer the backend still has at an old IP may have been found moved
    // while this job waited (printerAddress.ts).
    const ip = printerIp ? resolvePrinterIp(printerIp) : undefined;
    const parsed = printerPort ? parseInt(printerPort, 10) : NaN;
    const port = Number.isFinite(parsed) ? parsed : 9100;
    // Another IP than this queue's has its own queue: send through it, so two
    // jobs never hold connections to one printer at once.
    // `stillValid` runs at the head of that queue, right before any bytes go.
    const sendTo = (targetIp: string, stillValid?: () => boolean) => {
      const send = async () => {
        if (stillValid && !stillValid()) throw new StaleMoveError();
        await sendToPrinter(targetIp, port, buffer);
      };
      return targetIp === queueKey ? send() : runOnPrinterQueue(targetIp, send);
    };

    if (ip) {
      target = `${ip}:${port}`;
      logger.info(
        `Received print job ${jobId} for ${target} (${buffer.length} bytes)`
      );
      dispatch = sendTo(ip);
    } else {
      target = printerPort!;
      logger.info(
        `Received print job ${jobId} for local printer ${target} (${buffer.length} bytes)`
      );
      dispatch = sendToLocalPrinter(printerPort!, buffer);
    }

    try {
      await dispatch;
      logger.info(`Print job ${jobId} sent successfully to ${target}`);
      reportResult(jobId, 'success');

      if (ip) void learnPrinterMac(ip);
    } catch (err: any) {
      logger.error(`Print job ${jobId} failed for ${target}:`, err);
      // Surface a STABLE code, never the raw socket message. A printer that's
      // powered off / unplugged fails with different OS errors depending on
      // ARP-cache timing (EHOSTDOWN on the first try, a socket timeout once the
      // stale ARP entry is flushed), but to the user it's the same condition:
      // the printer is unreachable. The frontend maps PRINTER_OFFLINE to one
      // translated toast.
      const code = classifyPrinterError(err);

      // DHCP may have given the printer a new IP: look for its MAC and retry
      // there once before giving up.
      const move =
        ip && code === 'PRINTER_OFFLINE' ? await findMovedPrinter(ip) : null;

      if (ip && move) {
        const { newIp } = move;

        try {
          await sendTo(newIp, () => isMoveCurrent(ip, move));
          logger.info(
            `Print job ${jobId} sent successfully to ${newIp}:${port} (printer moved from ${ip})`
          );
          reportResult(jobId, 'success');
          void confirmPrinterMove(ip, move);
          return;
        } catch (retryErr) {
          if (retryErr instanceof StaleMoveError) {
            logger.warn(
              `Print job ${jobId} not retried at ${newIp}: the printer at ${ip} changed while it was searched for`
            );
          } else {
            noteMoveRetryFailed(ip);
            logger.error(
              `Print job ${jobId} retry at ${newIp}:${port} failed:`,
              retryErr
            );
          }
        }
      }
      reportResult(jobId, 'failed', code);
    }
  });
}
