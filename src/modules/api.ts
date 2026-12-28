import { createHash } from 'crypto';
import nconf from 'nconf';
import os from 'os';

import {
  CURL_CONNECT_TIMEOUT_S,
  curlExecJson,
  FetchFailureDetails,
  httpStatusError,
  tryFetchWithFallback,
  withTempJsonPayload,
} from './http';
import { FailureEpisode } from './failureEpisode';
import logger from './logger';
import { getVenueId, getWsSecret } from './psIdentity';

nconf.argv().env().file({ file: './config.json' });

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

// Per-env like QUICKORD_API_URL: the default is the prod key, so existing
// installs keep working, and a dev PS overrides it in config.json.
const APIKEY =
  nconf.get('QUICKORD_APIKEY') || 'desktop_H2WRdpoSEh7iOWD2iCZD7msTKOs';
const APPID = 'desktop';
// Per attempt, fetch and curl alike: slow venue uplinks need 11–18s a request.
const API_TIMEOUT_S = 30;

// Null when no usable LAN IPv4 is up (DHCP not settled at boot, or only
// virtual adapters). Never falls back to loopback or — unless the caller opts
// in — to a Hyper-V/WSL/Docker address: a wrong IP published to the backend
// breaks the FE's LAN pairing for the whole venue and nothing re-registers it.
export const getLocalIP = (
  options: { allowVirtual?: boolean } = {}
): null | string => {
  const interfaces = os.networkInterfaces();

  // Skip virtual/container interfaces that may shadow the real LAN IP
  const virtualPatterns =
    /^(vEthernet|WSL|docker|br-|veth|Hyper-V|VMware|VirtualBox|virbr)/i;

  let virtual: null | string = null;

  for (const name of Object.keys(interfaces)) {
    const iface = interfaces[name];

    if (!iface) continue;

    for (const alias of iface) {
      if (alias.family === 'IPv4' && !alias.internal) {
        if (virtualPatterns.test(name)) {
          if (!virtual) virtual = alias.address;
        } else {
          return alias.address;
        }
      }
    }
  }
  return options.allowVirtual ? virtual : null;
};

const escapeGraphqlString = (s: string): string =>
  s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

// Builds the `addError` mutation shared by every failure reporter. The BE logs
// each addError with a "Problem:" prefix, surfacing it as a Slack incident.
// Centralized so the fetch-failure and websocket-failure reporters can't drift
// in escaping or envelope shape.
const buildAddErrorMutation = (
  message: string,
  url: string,
  details: Record<string, unknown>
): string =>
  `mutation { addError(message: "${escapeGraphqlString(message)}", url: "${escapeGraphqlString(url)}", query: "${escapeGraphqlString(JSON.stringify(details))}") { _id } }`;

// Straight through curl: both reporters run when the normal path is suspect.
const sendIncident = async (
  apiUrl: string,
  message: string,
  url: string,
  details: Record<string, unknown>
): Promise<void> => {
  const query = buildAddErrorMutation(message, url, details);
  const result = await withTempJsonPayload({ query }, (tempFilePath) =>
    curlExecJson(
      `curl -s --connect-timeout ${CURL_CONNECT_TIMEOUT_S} -m ${API_TIMEOUT_S} -X POST "${apiUrl}" -H "Content-Type: application/json" -H "apikey: ${APIKEY}" -H "appId: ${APPID}" --data-binary "@${tempFilePath}"`
    )
  );

  if (result?.errors) {
    throw new Error(`addError was refused: ${JSON.stringify(result.errors)}`);
  }
};

// Reports a printer-server fetch failure to the BE by calling the existing
// `addError` GraphQL mutation. Uses curl directly to avoid recursion through
// the fetch path that just failed. Skipped when the network is fully down.
const reportFetchFailure = async (
  failure: FetchFailureDetails
): Promise<void> => {
  if (failure.networkDown) return;

  const apiUrl = nconf.get('QUICKORD_API_URL');

  if (!apiUrl) return;

  // Every venue reports the same method+url, so without the venueId an incident
  // is unattributable — the ErrorModel has no venueId column and addError does
  // not persist the caller's IP. Carried in both the message (what Slack shows)
  // and the details.
  const venueId = getVenueId() || 'unknown';

  // The streak is the headline: it's what says fetch is broken here rather than
  // blipping. socketReused=false alongside it rules out stale keep-alive.
  const streak = failure.consecutiveFallbacks;
  const message = `Problem: printer-server fetch failed for ${failure.method} ${failure.url} for venue ${venueId} — ${failure.fetchErrorName || 'Error'}: ${failure.fetchErrorMessage || 'unknown'} (fetch tried ${failure.fetchAttempts}×, curl ${failure.curlOk ? 'ok' : 'failed'}${streak ? `, ${streak} consecutive fallbacks` : ''})`;
  const details = {
    consecutiveFallbacks: failure.consecutiveFallbacks,
    curlDurationMs: failure.curlDurationMs,
    curlOk: failure.curlOk,
    fetchAttempts: failure.fetchAttempts,
    fetchDurationMs: failure.fetchDurationMs,
    fetchErrorCause: failure.fetchErrorCause,
    fetchErrorCode: failure.fetchErrorCode,
    responseStatus: failure.responseStatus,
    socketReused: failure.socketReused,
    venueId,
  };

  try {
    await sendIncident(apiUrl, message, failure.url, details);
    logger.info('Reported fetch failure to BE');
  } catch (err) {
    logger.error('Failed to report fetch failure to BE:', err);
  }
};

export interface UpdateFailure {
  /** What happened and what state the venue is in now. */
  outcome: string;
  venueId: string;
  version: string;
}

const UPDATE_REPORT_ATTEMPTS = 3;
const UPDATE_REPORT_RETRY_MS = 10_000;

/**
 * Raise an incident for a failed update. Sent by the updater itself, since a
 * failed rollback leaves no server to send it. Throws when no attempt landed.
 */
export const reportUpdateFailure = async (
  { outcome, venueId, version }: UpdateFailure,
  retryMs = UPDATE_REPORT_RETRY_MS
): Promise<void> => {
  const apiUrl = nconf.get('QUICKORD_API_URL');

  if (!apiUrl) throw new Error('QUICKORD_API_URL is not configured');

  // The Slack alert skips any line containing "admin", so no full paths either
  // (C:\Users\Admin\...).
  const message = `Problem: printer-server update to ${version} failed for venue ${venueId}: ${outcome}`;

  for (let attempt = 1; ; attempt += 1) {
    try {
      await sendIncident(apiUrl, message, 'printer-server/update', {
        venueId,
        version,
      });
      return;
    } catch (err) {
      if (attempt >= UPDATE_REPORT_ATTEMPTS) throw err;
      await sleep(retryMs);
    }
  }
};

export const apiCall = async (
  query: string,
  opts: { suppressFailureLogs?: boolean } = {}
): Promise<any> => {
  const apiUrl = nconf.get('QUICKORD_API_URL');

  const result = await tryFetchWithFallback<{ data?: any; errors?: any }>({
    url: apiUrl,
    method: 'POST',
    suppressFailureLogs: opts.suppressFailureLogs,
    fetchFn: async () => {
      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: APIKEY,
          appId: APPID,
        },
        body: JSON.stringify({ query }),
        signal: AbortSignal.timeout(API_TIMEOUT_S * 1000),
      });

      if (!response.ok) throw httpStatusError(response);
      const data = (await response.json()) as { data?: any; errors?: any };
      return { data };
    },
    curlFn: () =>
      withTempJsonPayload({ query }, (tempFilePath) =>
        curlExecJson(
          `curl -s --connect-timeout ${CURL_CONNECT_TIMEOUT_S} -m ${API_TIMEOUT_S} -X POST "${apiUrl}" -H "Content-Type: application/json" -H "apikey: ${APIKEY}" -H "appId: ${APPID}" --data-binary "@${tempFilePath}"`
        )
      ),
  });

  if (result.data?.errors && !opts.suppressFailureLogs) {
    logger.error('API call error:', JSON.stringify(result.data.errors));
  }

  return result.data;
};

// quickord-be updatePrinterServerIp errors that resending the same venueId,
// secret and IP can never fix. Matched exactly; anything else is retried.
const REGISTRATION_REJECTIONS: Record<string, string> = {
  forbidden:
    'the backend refused this server (wsSecret does not match the venue) — re-pair it',
  'updatePrinterServerIp.invalidIp': 'the backend refused this LAN address',
  'updatePrinterServerIp.packageNotActive':
    'the venue does not have the printer-server package active',
  'updatePrinterServerIp.venueNotFound':
    'the backend has no such venue — check the venueId and that QUICKORD_API_URL is the right environment',
};

export class RegistrationRejectedError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(
      `updatePrinterServerIp rejected: ${code} (${REGISTRATION_REJECTIONS[code]})`
    );
    this.name = 'RegistrationRejectedError';
    this.code = code;
  }
}

const rejectionCode = (errors: unknown): null | string => {
  if (!Array.isArray(errors)) return null;
  const codes: string[] = errors.map((e) => String(e?.message));
  const [first] = codes;
  const known = codes.every((c) => Object.hasOwn(REGISTRATION_REJECTIONS, c));

  return first && known ? first : null;
};

// One attempt. True on a confirmed 'ok'; anything else throws, so the retry
// loop below owns all the logging for a run of failed attempts.
export const registerPrinterServerIp = async (
  venueId: string,
  opts: { ip?: null | string; quiet?: boolean } = {}
): Promise<boolean> => {
  const localIp = opts.ip === undefined ? getLocalIP() : opts.ip;

  if (!localIp) return false;

  if (!opts.quiet) {
    logger.info(
      `Registering printer server IP: ${localIp} for venue: ${venueId}`
    );
  }

  // The secret proves this is the venue's own server; a backend older than
  // the argument rejects it as unknown, so ask once more without it.
  const secret = getWsSecret();
  const mutation = (withSecret: boolean) =>
    `mutation { updatePrinterServerIp(venueId: "${venueId}", ip: "${localIp}"${withSecret ? `, secret: ${JSON.stringify(secret)}` : ''}) { status ip } }`;
  let res = await apiCall(mutation(Boolean(secret)), {
    suppressFailureLogs: opts.quiet,
  });

  if (
    secret &&
    (res?.errors as { message?: string }[] | undefined)?.some((e) =>
      String(e?.message).includes('Unknown argument "secret"')
    )
  ) {
    res = await apiCall(mutation(false), { suppressFailureLogs: opts.quiet });
  }

  const rejected = rejectionCode(res?.errors);

  if (rejected) throw new RegistrationRejectedError(rejected);

  if (res?.errors) {
    throw new Error(
      `updatePrinterServerIp returned errors: ${JSON.stringify(res.errors)}`
    );
  }

  if (res?.data?.updatePrinterServerIp?.status !== 'ok') {
    throw new Error(
      `updatePrinterServerIp was not confirmed: ${JSON.stringify(res?.data ?? null)}`
    );
  }

  logger.info('Printer server IP registered successfully');
  return true;
};

const IP_REGISTRATION_RETRY_MS = 15_000;
// A dead uplink lasts hours, and every attempt costs a fetch plus a curl
// process, so slow down once a boot-time DHCP race is no longer the likely
// cause. Registration is not latency-critical: it only lets the FE find this
// PS on the LAN to pair it.
const IP_REGISTRATION_SLOW_RETRY_MS = 60_000;
const IP_REGISTRATION_FAST_ATTEMPTS = 4;
// Only virtual adapters up right after boot means DHCP hasn't settled. Past
// this window it's the machine's real address — on a Hyper-V external switch
// the host's LAN IP genuinely lives on a vEthernet adapter.
const VIRTUAL_IP_GRACE_MS = 5 * 60 * 1000;

// Once registered, keep watching: a new DHCP lease (router reboot) used to
// leave a stale IP in the backend until the next restart of this process, and
// the FE could no longer reach it to pair. Reading the address is local and
// free — only an actual change costs a call.
const IP_WATCH_MS = 5 * 60 * 1000;
// A rejected configuration is not resent until it changes; this re-check only
// catches a fix made on the backend side (venue created, package activated).
const IP_REGISTRATION_REJECTED_RECHECK_MS = 6 * 60 * 60 * 1000;

// Everything a rejection depends on. Hashed so the secret is never kept around
// in a form that could end up in a log.
const registrationConfigKey = (venueId: string, ip: string): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        nconf.get('QUICKORD_API_URL'),
        venueId,
        getWsSecret(),
        ip,
      ])
    )
    .digest('hex');

let ipRegistrationVenueId: null | string = null;

// Retries until the backend confirms, then re-registers whenever the address
// changes. The PS must not block on this: it only serves the FE's LAN pairing,
// while the pull channel — which does the printing — needs no IP at
// all. At boot the service starts before DHCP has a lease, so the first
// attempts legitimately have nothing to publish.
export const startPrinterServerIpRegistration = (venueId: string): void => {
  if (ipRegistrationVenueId === venueId) return;
  ipRegistrationVenueId = venueId;

  void (async () => {
    const episode = new FailureEpisode('Printer server IP registration');
    const startedAt = Date.now();
    let waitingLogged = false;
    // Only what the backend has confirmed, so a failed attempt is retried
    // instead of being remembered as done.
    let registeredIp: null | string = null;
    // A virtual address is only ever acceptable as the first one published.
    let registeredVirtual = false;
    // The configuration the backend last rejected outright, and when.
    let rejectedKey: null | string = null;
    let rejectedAt = 0;

    while (ipRegistrationVenueId === venueId) {
      let paused = false;
      const physicalIp = getLocalIP();
      // The grace window covers a boot with nothing real up yet; it must not
      // outlive the first registration, or a physical NIC that drops later gets
      // replaced by a vEthernet/WSL address and the FE can't pair over the LAN.
      const allowVirtual =
        Date.now() - startedAt >= VIRTUAL_IP_GRACE_MS &&
        (registeredIp === null || registeredVirtual);
      const ip =
        physicalIp ??
        (allowVirtual ? getLocalIP({ allowVirtual: true }) : null);

      if (!ip) {
        if (!waitingLogged) {
          waitingLogged = true;
          logger.warn(
            `No LAN IPv4 yet — deferring printer server IP registration, retrying every ${IP_REGISTRATION_RETRY_MS}ms`
          );
        }
      } else if (ip !== registeredIp) {
        waitingLogged = false;
        const key = registrationConfigKey(venueId, ip);
        paused =
          key === rejectedKey &&
          Date.now() - rejectedAt < IP_REGISTRATION_REJECTED_RECHECK_MS;

        // The same configuration the backend already refused waits for a change.
        if (!paused) {
          if (registeredIp) {
            logger.info(
              `LAN IP changed ${registeredIp} -> ${ip}, re-registering`
            );
          }
          try {
            // quiet from the second attempt on: the first failure's full dump
            // is already in the log and the episode carries the rest.
            if (
              await registerPrinterServerIp(venueId, {
                ip,
                quiet: episode.active || key === rejectedKey,
              })
            ) {
              episode.succeed();
              registeredIp = ip;
              registeredVirtual = ip !== physicalIp;
              rejectedKey = null;
            } else {
              episode.fail(new Error('no LAN IPv4 to register'));
            }
          } catch (err) {
            if (err instanceof RegistrationRejectedError) {
              // Not an outage: drop the streak so a corrected configuration
              // starts again at the fast retry pace.
              episode.reset();

              if (key !== rejectedKey) {
                logger.error(
                  `Printer server IP registration for venue ${venueId} at ${ip} rejected by the backend: ${err.message}. Not retrying until the venueId, wsSecret or LAN IP changes (re-checking every ${IP_REGISTRATION_REJECTED_RECHECK_MS / 3_600_000}h). This does not fix the installation's pairing.`
                );
              } else {
                logger.warn(
                  `Printer server IP registration still rejected: ${err.code}`
                );
              }
              rejectedKey = key;
              rejectedAt = Date.now();
              paused = true;
            } else {
              episode.fail(err);
            }
          }
        }
      }

      const settled = registeredIp !== null && ip === registeredIp;
      await sleep(
        settled
          ? IP_WATCH_MS
          : paused || episode.failureCount >= IP_REGISTRATION_FAST_ATTEMPTS
            ? IP_REGISTRATION_SLOW_RETRY_MS
            : IP_REGISTRATION_RETRY_MS
      );
    }
  })();
};

export { reportFetchFailure };
