/**
 * Long-poll pull client.
 *
 * Primary channel for receiving print jobs: instead of the backend pushing raw
 * ESC/POS over the WebSocket (fire-and-forget, lost on a half-open socket), the
 * printer-server pulls. It long-polls the backend for its venue's pending jobs,
 * runs each through the shared executePrintJob, and reports each outcome back
 * over HTTP. The WebSocket stays up as the liveness/control channel and still
 * carries test-page pushes.
 *
 * Delivery is at-most-once by design: the backend marks a job claimed the moment
 * it hands it to a poll, so a job is never re-delivered and can't double-print.
 * A job lost between claim and print ages out of the queue rather than reprinting
 * late; staff reprint manually if needed.
 */
import { registerPreExitTask, triggerUpdate } from '../autoupdate/autoupdate';
import { reportFetchFailure } from './api';
import { applyDesiredSettings } from './applySettings';
import { getBackendBaseUrl } from './backendUrl';
import { markFirstPoll } from './bootGate';
import { FailureEpisode } from './failureEpisode';
import {
  CURL_CONNECT_TIMEOUT_S,
  curlExecJson,
  httpStatusError,
  isCheapRetryableFetchError,
  tryFetchWithFallback,
  withTempJsonPayload,
} from './http';
import { logNetDiagnostics } from './netDiagnostics';
import scanNetworkForConnections from './network';
import { setVerboseUntil } from './logShipper';
import { checkPrinters } from './printer';
import {
  checkMissingPrinterMacs,
  checkPrinterMacsOnStartup,
  setPrinterAddressReporter,
  setPrinterMacReporter,
  withPrinterMacs,
} from './printerAddress';
import { executePrintJob } from './printJob';
import {
  getPrinterVersion,
  getVenueId,
  getWsSecret,
  triggerRestart,
} from './psIdentity';
import { getSyncedHash } from './settings';
import logger from './logger';

// Poll timeout must clear the backend's 20s hold with margin, so a healthy idle
// poll is answered empty by the server rather than aborted here. The margin is
// wide because this timer starts before the connection does: DNS + TCP + TLS
// come out of it, and on a slow venue uplink they alone can eat 5s (the connect
// timeout is 20s, see fetchAgent.ts). At 30s such a poll aborted while the
// backend was still answering normally. Nothing is lost by waiting longer: a backend that
// genuinely hangs is cut by Heroku's 30s router timeout into an HTTP 503, which
// arrives as a status error rather than an abort.
const POLL_TIMEOUT_MS = 45_000;

// fetch and curl both failed without any HTTP answer.
const isTransportFailure = (err: any): boolean =>
  !!err?.fetchFailure && err.fetchFailure.responseStatus === undefined;

// A slow venue uplink needs 11–18s per request; 10s cut every attempt short.
// curl gets what the fetch left of the attempt budget, not a fresh timer.
const RESULT_FETCH_TIMEOUT_MS = 25_000;
const RESULT_ATTEMPT_BUDGET_MS = 30_000;
const MIN_CURL_TIMEOUT_MS = 5_000;
// Extra fetch attempts before curl: a retry that succeeds was a blip, all-fail
// + curl-works is fetch-specific. Only cheap failures are retried (seconds).
// Poll-only: a result report races the backend's 120s claim-result timeout.
const POLL_FETCH_RETRIES = 2;
const FETCH_RETRY_DELAY_MS = 500;
// Retry schedule for a failed result report (fresh creds each attempt). Worst
// case is 3×30s + 7s = 97s, inside the backend's 120s claim-result sweep: a
// later report is ignored and the venue sees a false failure toast.
const RESULT_RETRY_DELAYS_MS = [2_000, 5_000];
// Back-off before retrying after a failed poll (uplink down, backend 5xx), so a
// hard outage doesn't spin the loop. A successful poll re-polls immediately.
const POLL_ERROR_BACKOFF_MS = 3_000;
// Spread applied to that back-off, as a fraction of it. A dyno restart fails
// every venue's held long-poll within the same millisecond, so a fixed wait
// would march all of them back onto the freshly-booted dyno together — a
// thundering herd landing exactly when it is least able to absorb one, which
// then risks failing them again in lockstep. Randomising each wait breaks the
// synchronisation after a single cycle.
const POLL_ERROR_BACKOFF_JITTER = 0.4;
// Rejected venue credentials won't fix themselves — a /settings sync has to
// land a new secret — so slow-retry instead of hammering the backend (matches
// the WS client's auth-failure handling).
const AUTH_RETRY_MS = 60_000;
// Re-check cadence while venueId/wsSecret aren't provisioned yet (a /settings
// sync will fill them in), so an un-provisioned PS doesn't hammer the backend.
const NO_CREDS_RETRY_MS = 5_000;
// Floor between polls while settings won't apply, and the answer time below
// which a poll counts as un-held. Pacing is the backend's job: told we can't
// take the settings (settingsApplyFailed in the poll body) it holds the poll
// normally instead of answering at once, which paces the retries without ever
// closing the channel jobs arrive on. This floor only covers a backend that
// ignores the flag — one that predates it, or a rollback — where the two would
// otherwise spin. Short and flat, so even then a job waits well inside the
// backend's 25s command and 60s freshness deadlines.
const SETTINGS_SPIN_GUARD_MS = 5_000;
const HELD_POLL_MS = 10_000;

// Raised when the backend rejects the pull channel's credentials. Two triggers:
// (1) the HTTP status is 401 — the authoritative signal, works even against a
// backend that predates the poll endpoint (it 401s without the body code); or
// (2) an upgraded backend flattens the rejection into a body code because our
// curl fallback flattens HTTP status into parsed JSON. Without either, a 401
// would look like a successful empty poll and the loop would spin with no
// backoff at all — which is exactly what happens when the PS ships before the
// BE+FE poll changes are deployed.
class PollRejectedError extends Error {}
// One auth incident log per episode; reset on the first successful poll.
let authFailureLogged = false;

// Belt-and-suspenders idempotency: the backend already claims a job once, but
// guard against ever running the same jobId twice. jobId -> expiry (ms).
const SEEN_TTL_MS = 120_000;
const seenJobs = new Map<string, number>();

// The poll loop runs continuously, so an unthrottled reportFetchFailure would
// raise a Slack incident per poll on a machine whose fetch is broken. One
// report per episode window is plenty — the curl fallback keeps jobs flowing.
const FETCH_FAILURE_REPORT_INTERVAL_MS = 60 * 60 * 1000;
let lastFetchFailureReportAt = 0;

// A single fallback is the link breathing; fetch that stays broken while curl
// works is the incident — only persistence tells them apart. Single fallbacks
// are counted in the fetch stats line instead.
// Poll-only: the poll is serialized, so its streak really is persistence;
// concurrent result reports could hit the threshold on one shared blip.
// The same streak sends result reports straight to curl.
const FETCH_FALLBACK_STREAK_TO_REPORT = 3;
let consecutiveFetchFallbacks = 0;

let running = false;
let loopDone: null | Promise<void> = null;
// Claimed prints until their result report settles; an update drains these.
const printsInFlight = new Set<Promise<void>>();

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

// One jittered back-off wait, within ±POLL_ERROR_BACKOFF_JITTER of the base.
const pollErrorBackoffMs = (): number =>
  Math.round(
    POLL_ERROR_BACKOFF_MS *
      (1 + POLL_ERROR_BACKOFF_JITTER * (Math.random() * 2 - 1))
  );

// A dead uplink otherwise wrote two structured fetch-failure dumps plus a
// stack trace per poll — 18MB across one 13h outage.
const pollFailures = new FailureEpisode('Print-job poll');
// An unwritable settings.json fails on every poll and never recovers on its
// own. Without an episode that is a warn plus an info every retry, forever.
const settingsApplyFailures = new FailureEpisode('Settings apply');

function alreadySeen(jobId: string): boolean {
  const now = Date.now();
  for (const [id, expiry] of seenJobs) {
    if (expiry <= now) seenJobs.delete(id);
  }

  if (seenJobs.has(jobId)) return true;
  seenJobs.set(jobId, now + SEEN_TTL_MS);
  return false;
}

// POST JSON to the backend with the same fetch→curl fallback as every other
// PS→BE call (api.ts): on some venue machines Node's fetch is broken by a
// proxy while curl works, and without the fallback the pull loop would fail
// every poll forever while the rest of the app hums along.
// fetchRetries and trackFallbackStreak are poll-only; see POLL_FETCH_RETRIES
// and FETCH_FALLBACK_STREAK_TO_REPORT.
async function postJson(
  path: string,
  body: Record<string, unknown>,
  {
    timeoutMs,
    fetchRetries = 0,
    trackFallbackStreak = false,
    suppressFailureLogs = false,
    attemptBudgetMs,
    curlFirst = false,
  }: {
    // Total for fetch + curl; curl gets the remainder. Unset: curl gets timeoutMs.
    attemptBudgetMs?: number;
    curlFirst?: boolean;
    fetchRetries?: number;
    suppressFailureLogs?: boolean;
    timeoutMs: number;
    trackFallbackStreak?: boolean;
  }
): Promise<any> {
  const url = `${getBackendBaseUrl()}${path}`;
  const startedAt = Date.now();
  const curlTimeoutMs = (): number =>
    attemptBudgetMs === undefined
      ? timeoutMs
      : Math.max(
          MIN_CURL_TIMEOUT_MS,
          attemptBudgetMs - (Date.now() - startedAt)
        );
  const result = await tryFetchWithFallback<any>({
    fetchRetries,
    retryDelayMs: FETCH_RETRY_DELAY_MS,
    suppressFailureLogs,
    curlFirst,
    shouldRetry: isCheapRetryableFetchError,
    curlFn: () =>
      withTempJsonPayload(body, (tempFilePath) =>
        curlExecJson(
          `curl -s --connect-timeout ${CURL_CONNECT_TIMEOUT_S} -m ${Math.ceil(curlTimeoutMs() / 1000)} -X POST "${url}" -H "Content-Type: application/json" --data-binary "@${tempFilePath}"`
        )
      ),
    fetchFn: async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(url, {
          body: JSON.stringify(body),
          headers: { 'Content-Type': 'application/json' },
          method: 'POST',
          signal: controller.signal,
        });

        if (!response.ok) {
          throw httpStatusError(response);
        }
        return { data: await response.json() };
      } finally {
        clearTimeout(timer);
      }
    },
    method: 'POST',
    url,
  }).catch((err) => {
    // curl failed too: a dead uplink, not fetch-specific.
    if (trackFallbackStreak) consecutiveFetchFallbacks = 0;
    throw err;
  });

  if (trackFallbackStreak) {
    // Only consecutive transport failures count: a 401/404/5xx came back over a
    // connection fetch opened fine, so it proves fetch works and breaks the
    // streak.
    const transportFallback =
      result.viaFallback && result.fetchFailure?.responseStatus === undefined;
    consecutiveFetchFallbacks = transportFallback
      ? consecutiveFetchFallbacks + 1
      : 0;
  }

  if (result.viaFallback && result.fetchFailure) {
    logger.debug(
      `${path}: fetch failed, curl fallback answered`,
      result.fetchFailure
    );

    // A 401 is an auth rejection, not the transient fetch/proxy failure the
    // curl fallback exists to paper over — curl just re-fetches the same 401,
    // and on a backend that predates the poll endpoint the 401 body carries no
    // authRejected code, so result.data would parse as a successful empty poll
    // and spin the loop. Surface it as a rejection regardless of body shape so
    // callers slow-retry. Scoped to the pull path (this postJson serves only
    // poll + result report); other PS→BE calls are untouched. Non-401 statuses
    // fall through to the fetch-failure report + normal error backoff below, so
    // we're not swallowing other errors — only the pull channel's own 401.
    if (result.fetchFailure.responseStatus === 401) {
      throw new PollRejectedError('backend rejected credentials (HTTP 401)');
    }
    const now = Date.now();

    if (
      trackFallbackStreak &&
      consecutiveFetchFallbacks >= FETCH_FALLBACK_STREAK_TO_REPORT &&
      now - lastFetchFailureReportAt > FETCH_FAILURE_REPORT_INTERVAL_MS
    ) {
      lastFetchFailureReportAt = now;
      reportFetchFailure({
        ...result.fetchFailure,
        consecutiveFallbacks: consecutiveFetchFallbacks,
      }).catch(() => {});
    }
  }
  return result.data;
}

// Report a job's outcome to the backend, retrying on failure. A dropped
// result is not just a lost metrics row: the backend's sweep would declare the
// job lost and broadcast a failure toast for paper that actually printed, so
// the report is worth several attempts. Detached from the pull loop — it must
// never block or crash it — and creds are re-read per attempt so a secret
// rotated mid-retry is picked up.
// Returns the retry chain so a caller that must not race the process exiting
// (the update command) can await the report landing; every other caller
// ignores it and stays fire-and-forget.
function reportResult(
  jobId: string,
  status: 'failed' | 'success',
  error?: string,
  result?: unknown
): Promise<void> {
  return (async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        const data = await postJson(
          '/print-jobs/result',
          {
            error,
            jobId,
            result,
            secret: getWsSecret(),
            status,
            venueId: getVenueId(),
          },
          {
            attemptBudgetMs: RESULT_ATTEMPT_BUDGET_MS,
            // Fetch is broken here (the poll keeps falling back): don't spend
            // the attempt on it, give curl the whole budget.
            curlFirst:
              consecutiveFetchFallbacks >= FETCH_FALLBACK_STREAK_TO_REPORT,
            timeoutMs: RESULT_FETCH_TIMEOUT_MS,
          }
        );

        // The curl fallback surfaces HTTP errors as parsed bodies, so a 4xx
        // arrives here as data without ok — treat anything unacknowledged as
        // a failed attempt.
        if (data?.ok === true) return;
        throw new Error(
          typeof data?.error === 'string' ? data.error : 'not acknowledged'
        );
      } catch (err) {
        const delay = RESULT_RETRY_DELAYS_MS[attempt];

        if (delay === undefined) {
          logger.error(
            `Failed to report print result for job ${jobId} after ${attempt + 1} attempts:`,
            err
          );
          return;
        }
        await sleep(delay);
      }
    }
  })();
}

// Returns whether the answer carried work, so the caller can tell an idle poll
// from one that just delivered a batch.
async function pollOnce(): Promise<boolean> {
  const startedAt = Date.now();
  const data = await postJson(
    '/print-jobs/poll',
    // Piggyback the version so the backend can surface it without depending on
    // the WS register — the pull channel is the primary transport. settingsHash
    // is always present (null when we hold none): its presence is how the
    // backend tells this build from one that can't take settings from a poll.
    // settingsApplyFailed says the last delivery couldn't be taken, so it holds
    // the poll instead of answering at once and re-sending on a loop.
    {
      secret: getWsSecret(),
      settingsApplyFailed: settingsApplyFailures.active,
      settingsHash: getSyncedHash() ?? null,
      venueId: getVenueId(),
      version: getPrinterVersion(),
    },
    {
      fetchRetries: POLL_FETCH_RETRIES,
      // Already inside a failing episode: the summary line carries it.
      suppressFailureLogs: pollFailures.active,
      timeoutMs: POLL_TIMEOUT_MS,
      trackFallbackStreak: true,
    }
  );

  // See PollRejectedError: a 401 read through the curl fallback parses as a
  // body with this code instead of throwing. Value mirrors the backend's
  // ERRORS.PRINT_JOBS.AUTH_REJECTED — keep the two in sync.
  if (data?.code === 'printJobs.authRejected') {
    throw new PollRejectedError(
      typeof data?.error === 'string' ? data.error : 'invalid venue credentials'
    );
  }

  // A successful poll always carries a jobs array (empty on an idle hold). A
  // body without one is an error the curl fallback didn't reject (a 5xx JSON
  // body: curl doesn't fail on HTTP status by default) — throw so the loop
  // hits its backoff instead of tight-looping with no pause.
  if (!Array.isArray(data?.jobs)) {
    throw new Error(
      `Unexpected poll response without a jobs array: ${JSON.stringify(data)?.slice(0, 200)}`
    );
  }
  setVerboseUntil(data.verboseLogsUntil);
  logger.debug(
    `Poll answered in ${Date.now() - startedAt}ms: ${data.jobs.length} job(s)${data.settings ? ', settings' : ''}`
  );

  // Settings first: jobs in this same answer must print with the config the
  // backend just sent, not the one it already knows is stale. A failure here
  // never costs the jobs — they print with what is on disk.
  if (data.settings && data.settingsHash !== getSyncedHash()) {
    let thrown: unknown;
    try {
      await applyDesiredSettings(data.settings, {
        authoritative: true,
        hash: data.settingsHash,
        // Already inside a failing episode: its own logs would repeat the same
        // write error on every retry, forever. The summary line carries it.
        quiet: settingsApplyFailures.active,
        source: 'pull channel',
      });
    } catch (err) {
      thrown = err;
    }

    // A settings.json that can't be written doesn't throw — it just leaves the
    // hash unacknowledged, so read the outcome instead of the exception.
    if (getSyncedHash() !== data.settingsHash) {
      settingsApplyFailures.fail(
        thrown ??
          new Error('settings applied but the hash was not acknowledged')
      );
    } else {
      settingsApplyFailures.succeed();
      void checkMissingPrinterMacs();
    }
  }

  const jobs = data.jobs;
  let dispatched = 0;
  for (const job of jobs) {
    if (!job?.jobId || alreadySeen(job.jobId)) continue;
    dispatchJob(job);
    dispatched += 1;
  }
  return dispatched > 0;
}

/**
 * Route one claimed job by its type. Prints (printRaw/testPrint) go through the
 * shared executePrintJob (per-printer serialization). Control commands run
 * immediately and in parallel — they must NOT queue behind print bytes, or a
 * user checking printer status during a print rush would wait for the queue to
 * drain. Each command is fire-and-forget: it reports its own result over HTTP,
 * so a slow probe never stalls the poll loop that dispatches the rest.
 */
function dispatchJob(job: {
  data?: unknown;
  jobId: string;
  printerIp?: string;
  printerPort?: string;
  type?: string;
}): void {
  switch (job.type) {
    // Undefined type is a legacy/print row; treat it as a raw print.
    case undefined:
    case 'printRaw':
    case 'testPrint':
      runPrint(job);
      return;
    case 'checkPrinters':
      runCommand(job.jobId, async () =>
        reportResult(job.jobId, 'success', undefined, await checkPrinters())
      );
      return;
    case 'scanNetwork':
      runCommand(job.jobId, async () =>
        reportResult(
          job.jobId,
          'success',
          undefined,
          await withPrinterMacs(await scanNetworkForConnections())
        )
      );
      return;
    case 'update':
      // Unlike restart, this one is awaited by the backend: reporting the
      // outcome is the point of the command. When an update actually starts,
      // the updater child stops this service as its first step — so the report
      // goes out from inside the beforeHandoff callback, which triggerUpdate
      // awaits *before* spawning that child. Registering it as a pre-exit task
      // too covers the capped-out case, where the handoff went ahead anyway.
      runCommand(job.jobId, async () => {
        const pending: { report?: Promise<void> } = {};
        const result = await triggerUpdate((started) => {
          const report = reportResult(job.jobId, 'success', undefined, started);
          pending.report = report;
          registerPreExitTask(report);
          return report;
        });

        if (pending.report) {
          await pending.report;

          // A handoff report went out saying the update started. It only comes
          // back 'failed' when the updater never came up and we are still here,
          // and then that report is a lie the backend would wait on forever —
          // fall through and correct it.
          if (result.state !== 'failed') return;
        }
        // No handoff happened: already-latest, or a version check that could
        // not reach the API / a non-Windows host. Those resolve with state
        // 'failed' rather than throwing, so report the error as a failure
        // instead of a success carrying the error in its payload.
        const failed = result.state === 'failed';
        await reportResult(
          job.jobId,
          failed ? 'failed' : 'success',
          failed ? result.error : undefined,
          result
        );
      });
      return;
    case 'restart':
      // Ack before exiting so the backend row settles; the process may die
      // before the report lands, which is harmless (the backend doesn't await
      // a restart result). Then trigger the actual restart.
      reportResult(job.jobId, 'success');
      triggerRestart();
      return;
    default:
      // A genuinely unknown kind: don't base64-decode it to a printer. NACK so
      // the backend's awaiting resolver gets a definite answer, not a timeout.
      logger.error(
        `Skipping job ${job.jobId} with unsupported type ${job.type}`
      );
      reportResult(job.jobId, 'failed', 'UNSUPPORTED_TYPE');
  }
}

function runPrint(job: Parameters<typeof executePrintJob>[0]): void {
  let settle!: () => void;
  const done = new Promise<void>((resolve) => {
    settle = resolve;
  });
  printsInFlight.add(done);
  void done.then(() => printsInFlight.delete(done));
  executePrintJob(job, (jobId, status, error) => {
    void reportResult(jobId, status, error).finally(settle);
  });
}

/**
 * Run a control command's async body detached from the poll loop, reporting a
 * failed result if it throws. Keeps the loop dispatching subsequent jobs while
 * a slow probe (offline-printer retries, LAN scan) runs.
 */
function runCommand(jobId: string, body: () => Promise<void>): void {
  void body().catch((err) => {
    logger.error(`Command job ${jobId} failed:`, err);
    reportResult(
      jobId,
      'failed',
      err instanceof Error ? err.message : String(err)
    );
  });
}

async function loop(): Promise<void> {
  let firstLoop = true;
  while (running) {
    if (!getVenueId() || !getWsSecret()) {
      if (firstLoop) {
        logger.warn(
          `Print-job poll deferred — missing venueId or secret. Retry every ${NO_CREDS_RETRY_MS}.`
        );
        firstLoop = false;
      }
      await sleep(NO_CREDS_RETRY_MS);
      continue;
    }
    try {
      const polledAt = Date.now();
      const delivered = await pollOnce();
      markFirstPoll();
      // Settings are in sync now; no-op after the first time.
      void checkPrinterMacsOnStartup();
      authFailureLogged = false;
      pollFailures.succeed();

      // See SETTINGS_SPIN_GUARD_MS: a backend that held the poll has already
      // paced this retry — and held it with the channel open, so jobs kept
      // arriving. An answer that carried jobs is the venue printing, not a
      // spin, and must not be slowed down either.
      if (
        settingsApplyFailures.active &&
        !delivered &&
        Date.now() - polledAt < HELD_POLL_MS
      ) {
        await sleep(SETTINGS_SPIN_GUARD_MS);
      }
    } catch (err) {
      if (err instanceof PollRejectedError) {
        // Its own episode with its own log line — don't let it inflate the
        // consecutive-failure count of the next transport outage.
        pollFailures.reset();

        if (!authFailureLogged) {
          authFailureLogged = true;
          logger.error(
            `Print-job poll rejected (${err.message}) — check venueId/wsSecret. Slow-retrying every ${AUTH_RETRY_MS}ms`
          );
        }
        await sleep(AUTH_RETRY_MS);
        continue;
      }
      logger.debug('Print-job poll failed:', err);

      // Once per episode, and only when nothing answered: a 5xx is the
      // backend, not this machine's network.
      if (!pollFailures.active && isTransportFailure(err)) {
        void logNetDiagnostics(`${getBackendBaseUrl()}/print-jobs/poll`);
      }
      pollFailures.fail(err);
      await sleep(pollErrorBackoffMs());
    }
  }
}

function startLoop(): void {
  loopDone = loop().finally(() => {
    loopDone = null;

    // Resumed while this loop was already on its way out.
    if (running) startLoop();
  });
}

// A printer found at a new IP (printerAddress.ts) is moved in the backend,
// which owns the IP. Resolves whether the backend took the move.
setPrinterAddressReporter(async (move) => {
  const data = await postJson(
    '/print-jobs/printer-address',
    { ...move, secret: getWsSecret(), venueId: getVenueId() },
    { timeoutMs: 15_000 }
  );

  if (data?.ok !== true) {
    throw new Error(
      typeof data?.error === 'string' ? data.error : 'not acknowledged'
    );
  }
  return data.updated === true;
});

// A MAC read at a printer's IP goes to the backend, which ships it back in the
// settings. Resolves whether the backend stored it.
setPrinterMacReporter(async (report) => {
  const data = await postJson(
    '/print-jobs/printer-mac',
    { ...report, secret: getWsSecret(), venueId: getVenueId() },
    { timeoutMs: 15_000 }
  );

  if (data?.ok !== true) {
    throw new Error(
      typeof data?.error === 'string' ? data.error : 'not acknowledged'
    );
  }
  return data.updated === true;
});

// Start the pull loop. Idempotent — a second call while already running no-ops.
// Also resumes after pausePullClient(); a loop still finishing its held poll
// just carries on.
export function initPullClient(): void {
  if (running) return;
  running = true;
  logger.info('Starting print-job pull loop');

  if (!loopDone) startLoop();
}

/**
 * Stop claiming jobs, then wait for the held poll to come back and for every
 * claimed print to reach paper and report, so stopping the service cuts none.
 * Capped, so a dead printer cannot hold an update back. Resolves true when
 * everything drained.
 */
export async function pausePullClient(capMs: number): Promise<boolean> {
  running = false;
  const drained = (async () => {
    // The held poll may still bring jobs, and they must be counted too.
    await loopDone;
    await Promise.all(printsInFlight);
    return true;
  })();
  return Promise.race([drained, sleep(capMs).then(() => false)]);
}
