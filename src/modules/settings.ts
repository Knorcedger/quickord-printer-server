import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { CharacterSet } from 'node-thermal-printer';
import { z } from 'zod';

import logger from './logger';

const CharacterSetEnum = z.nativeEnum(CharacterSet, {
  description: 'The character set to use for the printer.',
  invalid_type_error: 'characterSet must be a valid CharacterSet.',
  required_error: 'characterSet is required.',
});

export const PrinterTextOptions = z.enum(
  [
    'BOLD_PRODUCTS',
    'BOLD_ORDER_NUMBER',
    'BOLD_ORDER_TYPE',
    'BOLD_COMMENTS',
    'BOLD_CATEGORIES',
    'BOLD_PRICES',
  ],
  {
    description: 'The text options to use for the printer.',
    invalid_type_error: 'textOptions must be a valid PrinterTextOptions.',
    required_error: 'textOptions is required.',
  }
);

// 0 normal, 1 double width, 2 double both axes, 3 triple both axes. Level 1 is
// what the legacy BOLD_* flags have always printed. Left absent rather than
// defaulted: a stored 0 beats a legacy BOLD_* flag on the backend's resolver.
// An unset element arrives as null (the FE selects all six GraphQL fields), and
// rejecting it would 400 the whole venue payload, printers and modems included.
const textSizeLevel = z.preprocess(
  (value) => value ?? undefined,
  z
    .number({ invalid_type_error: 'text size level must be a number.' })
    .int()
    .min(0)
    .max(3)
    .optional()
);

export const PrinterTextSizes = z.object({
  categories: textSizeLevel,
  comments: textSizeLevel,
  orderNumber: textSizeLevel,
  orderType: textSizeLevel,
  prices: textSizeLevel,
  products: textSizeLevel,
});

export const PrinterSettings = z.object({
  id: z
    .string({
      invalid_type_error: 'id must be a string.',
    })
    .optional(),
  categoriesToPrint: z
    .array(z.string(), {
      description: 'The product categories to print on the receipt.',
      invalid_type_error: 'categoriesToPrint must be an array of strings.',
      required_error: 'categoriesToPrint is required.',
    })
    .optional()
    .default([]),
  // logoUtils: logoUtilsSchema.optional().nullable(),
  poweredByQuickord: z
    .boolean({
      description:
        'Whether to print the "Powered by Quickord" message on the receipt.',
      invalid_type_error: 'poweredByQuickord must be a boolean.',
      required_error: 'poweredByQuickord is required.',
    })
    .optional()
    .default(true),
  startOrder: z
    .boolean({
      description: 'Whether to print the start order on the receipt.',
      invalid_type_error: 'startOrder must be a boolean.',
      required_error: 'startOrder is required.',
    })
    .optional()
    .default(true),
  printVenueLogo: z
    .boolean({
      description:
        'Whether to print the venue logo above the issuer details. Ignored when issuerText is set, since that replaces the whole header.',
      invalid_type_error: 'printVenueLogo must be a boolean.',
    })
    .optional()
    .default(false),
  receiptFooterText: z
    .string({
      description:
        'Free text printed at the very bottom of AADE documents. Never printed on orders. Empty prints nothing.',
      invalid_type_error: 'receiptFooterText must be a string.',
    })
    .optional(),
  groupByCategory: z
    .boolean({
      description:
        'Whether to group products by their menu category on kitchen receipts.',
      invalid_type_error: 'groupByCategory must be a boolean.',
    })
    .optional()
    .default(false),
  buzzerEnabled: z
    .boolean({
      description:
        'Whether to sound the printer buzzer (ESC B) before every print. Printers without a buzzer ignore it.',
      invalid_type_error: 'buzzerEnabled must be a boolean.',
    })
    .optional()
    .default(false),
  hideOptionTitles: z
    .boolean({
      description:
        'Whether to print only the chosen values of a customization, without its title. Only applies when optionDetails is on.',
      invalid_type_error: 'hideOptionTitles must be a boolean.',
    })
    .optional()
    .default(false),
  optionSpacing: z
    .boolean({
      description:
        'Whether to feed a small gap before each customization on order tickets. Only applies when optionDetails is on.',
      invalid_type_error: 'optionSpacing must be a boolean.',
    })
    .optional()
    .default(false),
  printOrderLogo: z
    .boolean({
      description:
        'Whether to print the venue logo on order tickets. The backend renders the ticket; independent of printVenueLogo.',
      invalid_type_error: 'printOrderLogo must be a boolean.',
    })
    .optional()
    .default(false),
  vatAnalysis: z
    .boolean({
      description: 'Whether to print the VAT analysis on the receipt.',
      invalid_type_error: 'vatAnalysis must be a boolean.',
      required_error: 'vatAnalysis is required.',
    })
    .optional()
    .default(true),
  priceOnOrder: z
    .boolean({
      description: 'Whether to print the price on the order.',
      invalid_type_error: 'priceOnOrder must be a boolean.',
      required_error: 'priceOnOrder is required.',
    })
    .optional(),
  documentsToPrint: z
    .array(z.string(), {
      description: 'The documents to print on the receipt.',
      invalid_type_error: 'documentsToPrint must be an array of strings.',
      required_error: 'documentsToPrint is required.',
    })
    .optional()
    .default(['ORDER', 'ALP', 'ORDERFORM', 'PAYMENT-SLIP', 'TEXT']),
  optionDetails: z
    .boolean({
      description: 'Whether to print per-product option/customization details.',
      invalid_type_error: 'optionDetails must be a boolean.',
    })
    .optional(),
  printerType: z
    .enum(['KIOSK', 'DESKTOP'], {
      description: 'The type of the printer.',
      invalid_type_error: 'printerType must be a valid PrinterType.',
      required_error: 'printerType is required.',
    })
    .optional()
    .default('DESKTOP'),
  orderMethodsToPrint: z
    .array(z.string(), {
      description: 'The order methods to print on the receipt.',
      invalid_type_error: 'orderMethodsToPrint must be an array of strings.',
      required_error: 'orderMethodsToPrint is required.',
    })
    .optional()
    .default([
      'DELIVERY',
      'DINE_IN',
      'TAKE_AWAY_INSIDE',
      'TAKE_AWAY_PACKAGE',
      'EFOOD',
      'KIOSK',
      'KIOSK_INSIDE',
      'KIOSK_PACKAGE',
      'WOLT',
      'FAGI',
      'BOX',
      'SELF_SERVICE_DINE_IN',
    ]),
  categoriesToNotPrint: z
    .array(z.string(), {
      description: 'The product categories to not print on the receipt.',
      invalid_type_error: 'categoriesToNotPrint must be an array of strings.',
    })
    .optional(),
  characterSet: CharacterSetEnum,
  codePage: z
    .number({
      invalid_type_error: 'codePage must be a number.',
    })
    .optional()
    .default(17),
  copies: z
    .number({
      invalid_type_error: 'copies must be a number.',
      required_error: 'copies is required.',
    })
    .int({
      message: 'copies must be an integer.',
    })
    .default(1),
  documentCopies: z
    .array(
      z.object({
        copies: z.number().int().min(1).max(10).default(1),
        document: z.string(),
      }),
      {
        description:
          'Number of copies to print per document type. A missing entry means 1.',
        invalid_type_error: 'documentCopies must be an array.',
      }
    )
    .optional()
    .default([]),
  ip: z
    .string({
      description: 'The IP address of the printer.',
      invalid_type_error: 'ip must be a valid IPv4 address.',
      required_error: 'ip is required.',
    })
    .optional()
    .default(''),
  // The MAC the backend has for the printer at ip (printerAddress.ts).
  mac: z.string().optional(),
  name: z
    .string({
      invalid_type_error: 'printer name must be a string.',
      required_error: 'printer name is required.',
    })
    .optional()
    .default(''),
  // Vestigial: nothing here reads it, and the frontend only uses it as a
  // display fallback behind `name`. Optional because a printer saved without
  // one must not make the whole desired payload fail to parse.
  networkName: z
    .string({
      invalid_type_error: 'printer networkName must be a string.',
    })
    .optional()
    .default(''),
  port: z
    .string({
      invalid_type_error: 'printer port must be a string.',
    })
    .optional()
    .default(''),
  textOptions: z
    .array(PrinterTextOptions, {
      description: 'The text options to use for the printer.',
      invalid_type_error: 'textOptions must be an array of PrinterTextOptions.',
      required_error: 'textOptions is required.',
    })
    .optional()
    .default([]),
  // Per-element size levels (0-3). Accepted and round-tripped through settings.json so
  // the BE stays the single writer; the LAN-fallback renderer here still uses
  // textOptions, which the FE dual-writes for exactly that reason. A new value
  // inside the closed textOptions enum would 400 the whole venue's settings,
  // which is why this is a separate field.
  textSizes: PrinterTextSizes.optional(),
  transliterate: z.boolean().default(false),
});

export type IPrinterSettings = z.infer<typeof PrinterSettings>;

// Option details moved from the legacy 'OPTION-DETAILS' pseudo-document to a
// dedicated boolean. Fall back to the array for settings not yet migrated.
export const shouldPrintOptionDetails = (
  settings: Pick<IPrinterSettings, 'documentsToPrint' | 'optionDetails'>
): boolean =>
  settings.optionDetails ??
  settings.documentsToPrint?.includes('OPTION-DETAILS') ??
  false;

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

    // Partial syncs merge onto settings.printers; without it each one throws.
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

    settings.printers = settings.printers?.map((printer) => {
      return {
        ...printer,
        characterSet:
          CharacterSet[printer.characterSet] || CharacterSet.WPC1253_GREEK,
      };
    });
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
