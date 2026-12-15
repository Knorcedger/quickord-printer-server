import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { z } from 'zod';

import logger from './logger';

// Only what it takes to reach a printer. The backend renders every print and
// also sends the formatting fields, which the parse drops.
export const PrinterSettings = z.object({
  id: z.string().optional(),
  ip: z.string().optional().default(''),
  // The MAC the backend has for the printer at ip (printerAddress.ts).
  mac: z.string().optional(),
  name: z.string().optional().default(''),
  port: z.string().optional().default(''),
});

export type IPrinterSettings = z.infer<typeof PrinterSettings>;

export const ModemSettings = z.object({
  label: z.string().optional(),
  modemId: z.string().optional(),
  port: z.string({ required_error: 'the modem port is required' }),
  // Legacy: venueId lives top-level now, kept only so old settings.json still
  // resolves an identity. Never read except through getModems() fallbacks.
  venueId: z.string().optional(),
});

export type IModemSettings = z.infer<typeof ModemSettings>;

export const Settings = z.object({
  // Legacy single modem. Still accepted (and mirrored on save) for one release
  // cycle so a PS downgrade doesn't wipe the venue's modem.
  modem: ModemSettings.optional(),
  modems: z.array(ModemSettings).optional().default([]),
  printers: z.array(PrinterSettings),
  // The backend's hash of the settings it last handed us, stored verbatim and
  // echoed on every poll. We never compute it — one canonicalization, theirs.
  syncedHash: z.string().optional(),
  venueId: z.string().optional(),
  // Fingerprint of the rest of this file as we wrote it. A mismatch on load
  // means someone edited settings.json by hand, which drops syncedHash so the
  // next poll re-delivers the venue's real settings.
  writtenFingerprint: z.string().optional(),
  // Per-venue secret for authenticating the WS registration with the backend.
  // Synced DB -> local via the frontend's settings push, same path as venueId.
  wsSecret: z.string().optional(),
});

export type ISettings = z.infer<typeof Settings>;

let settings: ISettings = {
  modem: { port: '', venueId: '' },
  modems: [],
  printers: [],
};

// Single source of truth for "which modems are active". Prefers the canonical
// modems[] and falls back to the legacy single modem so existing installs keep
// working before the first save from a new frontend.
export const getModems = (s: ISettings = settings): IModemSettings[] => {
  const list = s.modems?.length ? s.modems : s.modem?.port ? [s.modem] : [];
  return list.filter((m) => !!m.port);
};

// Fingerprint of everything except the two bookkeeping fields, so the check
// doesn't depend on its own result. Also used to tell a settings push that
// changes nothing from one that does.
export const settingsFingerprint = (s: ISettings): string => {
  const { syncedHash: _hash, writtenFingerprint: _fp, ...rest } = s;
  return createHash('sha256').update(JSON.stringify(rest)).digest('hex');
};

export const getSyncedHash = (): string | undefined => settings.syncedHash;

export const loadSettings = async () => {
  try {
    if (!fs.existsSync('./settings.json')) {
      logger.info('Settings file not found. Creating new settings file.');
      fs.writeFileSync('./settings.json', JSON.stringify(settings, null, 2));
      return;
    }

    const parsed = JSON.parse(fs.readFileSync('./settings.json', 'utf8'));

    // Valid JSON of the wrong shape (e.g. `null`) would replace the defaults and
    // crash later reads and saves, so keep the defaults instead.
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      logger.error('settings.json is not an object; keeping default settings');
      return;
    }
    settings = parsed;

    // Every reader iterates settings.printers; without it each one throws.
    // Done before the fingerprint check so the backend re-delivers in full.
    if (!Array.isArray(settings.printers)) {
      logger.warn('settings.json has no printers array; starting with none');
      settings.printers = [];
    }

    // A hand-edited file no longer matches the hash the backend knows about, so
    // forget it and let the next poll deliver the settings the venue really has.
    if (
      settings.syncedHash &&
      settings.writtenFingerprint !== settingsFingerprint(settings)
    ) {
      logger.warn(
        'settings.json changed outside the sync; dropping syncedHash so the backend re-delivers'
      );
      settings.syncedHash = undefined;
    }

    logger.info('Settings loaded:', stripSecrets(settings));
  } catch (error) {
    logger.error('Error reading settings file:', error);
  }
};

// Returns what stopped the write, or null when it landed: a caller that records
// a sync hash must not acknowledge settings that never made it to disk. The
// error is returned rather than logged because the write is retried on every
// poll, and only the caller knows whether this one is already a known failure.
export const saveSettings = async (): Promise<Error | null> => {
  try {
    settings.writtenFingerprint = settingsFingerprint(settings);
    fs.writeFileSync('./settings.json', JSON.stringify(settings, null, 2));
    return null;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
};

export const getSettings = () => {
  return { ...settings };
};

// Single source of truth for which fields are credentials that must never be
// logged or returned over HTTP. Route every log line / HTTP response that may
// carry settings through this, so adding a second secret (or renaming wsSecret)
// is a one-line change that can't be missed at one site and re-leak the value.
export const stripSecrets = <T extends { wsSecret?: string }>(
  obj: T
): Omit<T, 'wsSecret'> => {
  const { wsSecret: _wsSecret, ...rest } = obj;
  return rest;
};

// Settings for the unauthenticated HTTP GET /settings response. Strips
// wsSecret: the FE only ever pushes it (via POST), never reads it back, and
// the credential must not be exposed to anything that can reach port 7810.
export const getPublicSettings = () => stripSecrets(settings);

export const updateSettings = (newSettings: ISettings) => {
  settings = { ...newSettings };
};
