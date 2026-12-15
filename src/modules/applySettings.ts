/**
 * Applying settings: the venue identity from a LAN POST /settings, everything
 * else from the backend's pull channel. Lives here rather than in settings.ts
 * because it drives printers and modems, and those import settings.ts.
 */
import logger from './logger';
import { syncModems } from './modem';
import { setupPrinters } from './printer';
import {
  getModems,
  getSettings,
  IModemSettings,
  saveSettings,
  Settings,
  settingsFingerprint,
  updateSettings,
} from './settings';

// A failed write leaves the live settings ahead of settings.json. Retry it on
// the next apply even when nothing changed — the file may have recovered since.
let persistPending = false;

/**
 * Write the live settings to settings.json, and on failure report no hash at
 * all. Falling back to the hash on disk would name settings the venue has
 * already stopped running: revert the backend to that state and it sees a
 * match, stops sending, and nothing is left to repair the live drift.
 */
const persist = async (quiet: boolean): Promise<void> => {
  const error = await saveSettings();

  if (!error) {
    persistPending = false;
    return;
  }

  persistPending = true;
  updateSettings({ ...getSettings(), syncedHash: undefined });

  // One line, and only outside a known failure episode: an unwritable file
  // fails on every poll, and the caller's episode summary already carries it.
  if (!quiet) {
    logger.warn(
      `Could not write settings.json (${error.message}); not acknowledging the settings as synced`
    );
  }
};

/** One modem that won't open must not fail the settings apply around it. */
const reconcileModems = async (modems: IModemSettings[]): Promise<void> => {
  try {
    await syncModems(modems);
  } catch (modemError) {
    logger.error(
      'Failed to initialize modems, continuing without modem:',
      modemError
    );
  }
};

export class VenueMismatchError extends Error {
  ownVenueId: string;

  constructor(ownVenueId: string, incomingVenueId: string) {
    super(
      `Rejected settings sync from different venue: ${incomingVenueId} (own: ${ownVenueId})`
    );
    this.ownVenueId = ownVenueId;
  }
}

/**
 * The LAN POST /settings: take only the venue identity and secret a PS needs
 * before it can poll. Printers and modems are ignored and arrive over pull, so
 * an old FE that still sends the full state can neither change them nor fail.
 * Another venue's push is rejected; the first one claims an unclaimed PS.
 */
export const applyBootstrapIdentity = async (incoming: {
  venueId?: unknown;
  wsSecret?: unknown;
}): Promise<{ isFirstClaim: boolean; venueId: string }> => {
  const oldSettings = getSettings();
  const ownVenueId = oldSettings.venueId || getModems(oldSettings)[0]?.venueId;
  const incomingVenueId =
    typeof incoming.venueId === 'string' ? incoming.venueId : '';

  if (!incomingVenueId) throw new Error('venueId is required');

  if (ownVenueId && incomingVenueId !== ownVenueId) {
    throw new VenueMismatchError(ownVenueId, incomingVenueId);
  }

  const venueId = ownVenueId || incomingVenueId;
  // A push without a secret must not wipe the one already on disk.
  const wsSecret =
    (typeof incoming.wsSecret === 'string' && incoming.wsSecret) ||
    oldSettings.wsSecret;

  if (venueId !== oldSettings.venueId || wsSecret !== oldSettings.wsSecret) {
    updateSettings(Settings.parse({ ...oldSettings, venueId, wsSecret }));
    await persist(false);
  }

  return { isFirstClaim: !ownVenueId, venueId };
};

/**
 * Replace the local settings with the venue's full desired state from the pull
 * channel: a field it omits is unset in the database. `hash` is the backend's,
 * stored verbatim for the next poll to echo. `quiet` silences this apply's own
 * logs while the caller retries a failure it has already reported.
 */
export const applyDesiredSettings = async (
  incoming: any,
  { hash, quiet = false }: { hash: string; quiet?: boolean }
): Promise<void> => {
  const oldSettings = getSettings();

  // Venue guard: reject settings sync from a different venue
  const ownVenueId = oldSettings.venueId || getModems(oldSettings)[0]?.venueId;
  const incomingVenueId = incoming.venueId;

  if (ownVenueId && incomingVenueId && incomingVenueId !== ownVenueId) {
    throw new VenueMismatchError(ownVenueId, incomingVenueId);
  }

  // A cleared field can arrive as null, which the schema rejects for the whole
  // venue: drop it so the default applies.
  const printers = incoming.printers.map((printer: Record<string, unknown>) => {
    const cleaned = Object.fromEntries(
      Object.entries(printer).filter(([, v]) => v !== null)
    );

    if (typeof cleaned.ip === 'string') {
      cleaned.ip = cleaned.ip.replace('\r', '');
    }
    return cleaned;
  });

  // Force own venueId — accept first time, lock after.
  // The pull payload never carries wsSecret, so keep the one on disk.
  const parsed = Settings.parse({
    ...incoming,
    printers,
    syncedHash: hash,
    venueId: ownVenueId || incomingVenueId,
    wsSecret: incoming.wsSecret || oldSettings.wsSecret,
  });

  const modems = getModems(parsed);

  if (parsed.modems.some((m) => !m.port)) {
    logger.warn('Save settings was passed a modem without a port, ignored');
  }

  // Write the canonical list and keep the legacy single-modem mirror for one
  // release cycle, so a PS rollback doesn't wipe the venue's modem. Old
  // builds read venueId off the modem itself, so the mirror must carry it.
  const newSettings = {
    ...parsed,
    modem: modems[0]
      ? { ...modems[0], venueId: modems[0].venueId ?? parsed.venueId ?? '' }
      : undefined,
    modems,
  };

  // A change to fields the PS does not keep (formatting) still moves the hash.
  // Record it and skip setupPrinters: rebuilding identical handles only churns.
  if (settingsFingerprint(newSettings) === settingsFingerprint(oldSettings)) {
    // persistPending: an earlier write failed, so settings.json is behind even
    // though this payload changes nothing. This is the retry.
    if (hash !== oldSettings.syncedHash || persistPending) {
      updateSettings({ ...oldSettings, syncedHash: hash });
      await persist(quiet);
    }

    // Modems still reconcile: one whose reconnect attempts ran out stays dead
    // until something reopens it, and an unchanged push is what the venue has
    // to reach for. syncModems leaves open and reconnecting ports untouched,
    // so only the dead ones are revived.
    await reconcileModems(modems);

    if (!quiet) logger.info('Settings unchanged from pull channel');

    return;
  }

  updateSettings(newSettings);

  await persist(quiet);
  setupPrinters(newSettings);
  await reconcileModems(modems);

  if (!quiet) logger.info('Settings applied from pull channel');
};
