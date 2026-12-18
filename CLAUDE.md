# Quickord Printer Server

## Overview

Node.js/TypeScript Express server (port 7810) that bridges the Quickord restaurant ordering platform with ESC/POS thermal printers. It pulls print jobs the backend has already formatted and sends them to configured printers via TCP (network) or a device path (USB/shared). Formatting lives in the backend only.

### Backend channel

The server talks to the backend over a **single HTTP long-poll pull channel** (`pullClient.ts`): it polls for its venue's pending print jobs, runs each through `printJob.ts`, and reports outcomes back over HTTP. The same channel carries liveness, control ops (check printers / scan network / restart / update), test prints, and version reporting. When the pull channel is down the backend returns `PS_OFFLINE_NO_FALLBACK` and nothing prints. There is no LAN print path: the HTTP server only serves `GET /`, `GET|POST /settings` (bootstrap) and `GET /status`, and answers everything else with a JSON 404 `ROUTE_NOT_FOUND`.

## Tech Stack

- **Runtime**: Node.js (v24.8.0)
- **Language**: TypeScript (ES2022)
- **Framework**: Express.js
- **Printer Protocol**: ESC/POS via `node-thermal-printer`
- **Serial Communication**: `serialport` (for USB printers and modem)
- **Validation**: Zod schemas

## Project Structure

```
src/
├── index.ts                    # Entry point - Express server, routes, startup
├── modules/
│   ├── printer.ts              # Printer registry, WiFi keep-alive, checkPrinters
│   ├── pullClient.ts           # Long-poll pull loop — sole backend channel (see below)
│   ├── printJob.ts             # Raw ESC/POS job execution (TCP/local)
│   ├── printerQueue.ts         # Per-printer job serialization
│   ├── usbPrinter.ts           # Windows shared-printer online check
│   ├── psIdentity.ts           # venueId/secret/version accessors + restart trigger
│   ├── api.ts                  # Backend GraphQL calls (IP register, error reporting)
│   ├── backendUrl.ts           # Derives the backend HTTP base from QUICKORD_API_URL
│   ├── settings.ts             # Zod schemas, settings load/save to settings.json
│   ├── modem.ts                # Serial modem for phone call routing
│   ├── netDiagnostics.ts       # One-line network probe logged when a poll outage starts
│   ├── network.ts              # Network scanner for printer discovery, ARP table reader
│   ├── printerAddress.ts       # Finds a network printer by MAC after DHCP moves it
│   └── logger.ts               # File logging with rotation
├── resolvers/
│   └── settings.ts             # POST /settings bootstrap handler
└── autoupdate/
    └── autoupdate.ts           # GitHub release auto-update after startup
```

## Key Files

- `config.json` - Server config (port, update URLs, API URL)
- `settings.json` - Runtime printer configurations (created at first run, not in git)
- `version` - Current version tag, checked by auto-update
- `scripts/build.sh` - Build script that compiles TS and creates release zip
- `scripts/create_version_file.js` - Auto-generates version by incrementing counter
- `scripts/create_release.js` - Creates GitHub release and uploads assets via Octokit (requires `GITHUB_TOKEN`)
- `deploy.sh` - Full release script (Windows only: builds exe, copies native modules, zips everything)

## Build & Release

```bash
# Install dependencies
npm install

# Development
npm run start:dev

# Typecheck (tsrs, the Rust port of TypeScript 7; `npm run typecheck:tsc` runs tsc)
npm run typecheck

# Lint and formatting (CI runs both, plus typecheck and tests, on every PR)
npm run lint            # npm run lint:fix to apply the fixable ones
npm run format:check    # npm run format to rewrite

# Build & create release zip
npm run build
# This runs: typecheck → compile TS to dist/ → zip dist + config + package files

# Output: quickord-cashier-server.zip (upload this to GitHub release)
```

### Version Format

`vYYYY.MM.DD-NNNNNN` where `NNNNNN` is a sequential counter that increments from the previous version (e.g. `v2026.03.16-019156` → `v2026.03.20-019157`).

### Release Process

1. Bump the version: `node scripts/create_version_file.js`
2. Build: `npm run build`
3. Commit and push
4. Create the GitHub release:
   ```bash
   gh release create v2026.03.20-019157 \
     ./quickord-cashier-server.zip \
     --title "v2026.03.20-019157" \
     --generate-notes \
     --latest
   ```
   Alternatively, use `node scripts/create_release.js` with `GITHUB_TOKEN` and `TAG` env vars set (this also uploads `requirements.zip` for the exe build).
5. Venue printer servers auto-update on next startup

### Full Windows Build (exe)

Run `deploy.sh` on Windows. This builds the exe via nexe, copies native node_modules (@serialport, etc.), and creates the full zip with service files. Requires C++ build tools, Python, and nasm.

It also rebuilds `updater.exe` (`npm run build:updater`, nexe over `updater-exe/updater.js`) before copying it into the release. `updater.exe` is the standalone binary `force_autoupdate.bat` runs; it is checked in, so without that rebuild step a release would ship whatever binary was built last and source changes to `updater-exe/updater.js` would never reach venues. The compiled binary resolves the install directory from `process.execPath` (nexe's `__dirname` points inside the binary's virtual filesystem).

## Windows Service Deployment

On customer machines the server runs as a Windows service via **WinSW**:

- `printerServerService.exe` - WinSW binary (renamed). Wraps `printerServer.exe` as a service named `printerServer`.
- `printerServerService.xml` - WinSW config (id, executable, start mode, dependencies). Read only at `install` time — changes are NOT auto-applied to existing installations.
- Start mode is plain `Automatic` with dependencies on Tcpip/Dnscache/NlaSvc, not delayed: delayed start kept venues without a PS for ~2 min after every reboot. The pull loop and IP registration retry until the network is up.
- `install_printer_service.bat` / `uninstall_printer_service.bat` / `start_printer_service.bat` / `stop_printer_service.bat` - wrappers around `printerServerService.exe install/uninstall/start/stop`.

On a normal boot the release check runs only after `app.listen()` and `initPullClient()`, through `triggerUpdate(undefined, false)`, so the server prints while it checks and downloads. It shares the in-flight guard with the remote `update` command, keeps the failed-release cap (`force = false`), and retries once after 2 min when GitHub was unreachable. The version check is capped at 20s and the download at 10 min (fetch `AbortSignal.timeout`, curl `--connect-timeout`/`--max-time`). Right before the handoff (boot or remote), `pausePullClient()` stops claiming jobs and waits, capped at 45s, for the held poll and every claimed print to finish and report; if the updater cannot start, the loop resumes.

The handoff is the dangerous moment: the updater _is_ the new build, launched as `<staged>/builds/printerServer.exe --update`. A release that cannot start cannot install itself or roll itself back — a zip missing `node_modules` dies in `require('serialport')` before any updater code runs, and the server that agreed to step aside is already gone. So `validateStagedBuild()` checks the staged tree _before_ the handoff, `waitForExeLock()` requires the child to still hold the exe after a settle window rather than merely to have opened it, and `deploy.sh` refuses to ship a zip that is missing any of those pieces.

`builds/failed-release.json` is written by both updaters when an install fails, and counts the attempts for that release tag. The boot-time check writes it too, for the failures that happen before the child exists (a staged build that will not validate or will not start) — passing the tag explicitly, since there is no new build to read a version out of. After `MAX_RELEASE_ATTEMPTS` (3) the boot-time check stops downloading that release, so a rollback cannot loop forever. The `--update` child repeats the check (`overCapRelease()`) before it stops the service, because a rollback restarts an install that may predate the boot-time check; there the loop costs a download instead of a stop-copy-rollback cycle. A newer tag, or any explicit update (remote command, `force_autoupdate.bat`), clears it — an explicit update passes `--force` down to the child so both checks stand aside.

The backup of the previous install is deleted only once the new build answers `GET /status` twice, 5s apart (`waitUntilServing()`): WinSW reports Running even for an exe that dies right after it was spawned. The wait (90s) ends early once neither the service nor a plain process has run the exe for 15s. If it never answers, `restoreInstallWithRetry()` puts the backup back (3 attempts, stopping whatever runs from the install before each) and the release is marked with all its attempts spent, because every retry would be another outage. Windows often refuses to rename an install folder that an editor or watcher holds open, so the restore then moves the backup's entries one by one, `builds` first so a retry never deletes what already moved. When the rollback fails, the marker is also written into the backup, so restoring it by hand does not download the same release straight back. The updater then raises an incident through `reportUpdateFailure()` (`addError`, `Problem: printer-server update to <version> failed for venue <id>: ...`), also when the rollback fails or the updater crashes. The incident says whether the exe stayed up, plus any CodeIntegrity, Defender or Application Error event that names it (`startFailure.ts`), read after the previous version is back up, and WinSW's own start error (e.g. an application control policy block), read from `printerServerService.wrapper.log` before the rollback overwrites it. It is read as UTF-8, or in the ANSI code page when it is not; the message stays in the language Windows wrote it. The `autoupdate.log` lines raise nothing: the backend strips the `Problem` word from shipped logs. The Slack alert skips any line containing "admin", so keep that word out of incident messages.

When the `--update` child aborts on the cap it also has to hand the machine back to something that _serves_. An install older than the boot-time check downloads the same release before it listens, so starting it plainly would just feed the loop; the child adds `<arguments>--noupdate</arguments>` to that install's `printerServerService.xml` (WinSW reads it on every start) and, if that edit fails, launches the exe directly with `--noupdate` rather than starting the service. Installs that do read the marker are started normally, so a later release still reaches them on their own — the update check writes `builds/honors-failed-release` to advertise that. The next successful install lays the release's own xml down and undoes the suppression.

To change service config (start mode, dependencies, failure actions) on already-installed machines, either reinstall the service or run `sc.exe config` / `sc.exe failure printerServer ...`. `applyServiceConfig()` in `autoupdate.ts` applies both on every `--update` phase (idempotent) — that is how existing installs get the `<onfailure>` restart policy, since copying a newer xml does not.

## Code Style

- **Never add a `Co-Authored-By:` trailer to commit messages.**
- **Import order is load order.** ESLint does not sort import statements: `src/index.ts` must load `installDir` first, and some modules import each other.
- **Keep comments short.** One or two lines. Explain the non-obvious _why_, not the reasoning that led there. No multi-paragraph rationale blocks above constants or functions.

## Key Patterns

- **Settings are per-printer**: Each printer in the `settings.json` array keeps only `id`, `name`, `ip`, `port` and `mac`. The backend renders every print and still sends the formatting fields (categories, documents, `characterSet`…) for older builds; the schema drops them.
- **Settings come from the backend**: the database is the source of truth. Each poll echoes `syncedHash`; when it differs, the poll answer carries the full desired settings, applied by `applyDesiredSettings` and cached in `settings.json`.
- **Moved printers are found by MAC**: the backend stores each network printer's MAC and ships it in the settings. The PS reads it from the ARP table for every printer once per process after the first poll, for every printer without one each time new settings apply (a printer saved from a scan, or one whose IP was edited), and after a successful TCP print while the backend has none, and posts it to `/print-jobs/printer-mac` only when it differs. Scan results carry each printer's own MAC for display; the dashboard never saves it. When a print fails as `PRINTER_OFFLINE`, one /24 scan on port 9100 (shared per subnet, skipping printers mid-job) looks for that MAC at exactly one other IP that no configured printer uses; the job is retried there and the move is reported to the backend (`/print-jobs/printer-address`), which owns the IP. Until the new IP arrives in settings, jobs for the old IP are redirected locally for up to 10 minutes, only while the same printer is still configured there, and queue under the new IP. A MAC shared by several IPs (router, Wi-Fi extender) is never reported. The backend drops the MAC when someone edits the IP, and refuses a MAC another printer of the venue holds.
- **Poll outages log a network probe**: when fetch and curl both fail a poll with no HTTP answer, `netDiagnostics.ts` logs one `network diagnostics` warn line per episode: local IPv4s, default gateway ping (Windows only), DNS for the backend host, TCP to each resolved backend address, and TCP to `1.1.1.1:443`. It runs off the poll loop and never delays a retry.
- **LAN `/settings` is bootstrap-only**: `POST /settings` takes only `venueId` + `wsSecret` (`applyBootstrapIdentity`); printers/modems in the body are ignored. Another venue's push gets 403. `GET /settings` returns only `{ venueId, claimed, settingsHash, version }`.

## Related Repos

- **quickord-fe** (`../quickord-fe`): Frontend app. Printer settings UI is at `apps/app-desktop/pages/venue/[venueId]/printer-settings.tsx` with the configure modal at `apps/app-desktop/components/printerSettings/ConfigureModal.tsx`.
- **quickord-be** (`../quickord-be`): Backend API. Printer settings model at `models/PrinterSettingsModel.ts`.
