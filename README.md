<div align="center">

[<img src="https://raw.githubusercontent.com/hydralauncher/hydra/refs/heads/main/resources/icon.png" width="144"/>](https://help.hydralauncher.gg)

  <h1 align="center">Hydra Launcher</h1>

  <p align="center">
    <strong>Hydra Launcher is an open-source gaming platform created to be the single tool that you need in order to manage your gaming library. Hydra is written in Node.js (Electron, React, Typescript), Python, and Rust.</strong>
  </p>

[![build](https://img.shields.io/github/actions/workflow/status/hydralauncher/hydra/build.yml)](https://github.com/hydralauncher/hydra/actions)
[![release](https://img.shields.io/github/package-json/v/hydralauncher/hydra)](https://github.com/hydralauncher/hydra/releases)
[![chocolatey](https://img.shields.io/chocolatey/v/hydralauncher.svg)](https://community.chocolatey.org/packages/hydralauncher)

![Hydra Launcher Home Page](./docs/screenshot.png)

</div>

## Features

- Add games that you own to your library
- Have a nice profile that shows what you are playing to your friends
- Save your game progress in the cloud with Hydra Cloud
- Unlock achievements
- Navigate through a rich catalogue with a powerful suggestion algorithm
- Discover new games that you haven't played before

## Build from source and contributing

Please, refer to our Documentation pages: [docs.hydralauncher.gg](https://docs.hydralauncher.gg/getting-started)

### Local development requirements

- Node.js + Yarn
- Python 3.9+ with `pip install -r requirements.txt`
- Rust toolchain (for `hydra-native`)

After installing dependencies, `postinstall` now builds the Rust native addon automatically (`hydra-native/hydra-native.node`).

Packaging scripts (`yarn build:win`, `yarn build:mac`, `yarn build:linux`, `yarn build:unpack`) now run `yarn build:python-rpc` automatically.

## Contributors

<a href="https://github.com/hydralauncher/hydra/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=hydralauncher/hydra" />
</a>

## This fork: Yandex Disk Cloud Backup

This fork adds a free alternative to the paid Hydra Cloud subscription —
automatic backup of saves and achievements to your own **Yandex Disk**
account. No subscription, no third-party servers — just your own cloud
storage.

This was proposed to the official Hydra repository
([PR #2597](https://github.com/hydralauncher/hydra/pull/2597)) but the
maintainers decided not to include it in core. This fork exists and is
maintained separately for anyone who wants the functionality anyway.

### PC games

- Automatic backup on game exit, plus every 30 minutes during long play
  sessions (crash/power-loss protection)
- Manual backup button right on the game page, with live upload progress
- Bulk backup for the whole library in one click
- Skips re-uploading when the save hasn't actually changed, to save
  bandwidth and avoid hitting Yandex's API too often
- Automatic restore on first launch on a new PC (only fills in when no
  local save exists — never silently overwrites an existing one)
- Manual restore from a full history of backups per game, with retention
  (keep the last N versions, configurable)

### Emulator saves (PS1 / PS2 / PS3)

Emulator saves aren't tied to a single game the way PC saves are — a PS1/PS2
memory card can hold several games at once. This fork specifically
targets the modes where each game gets its own clean save slot, so there's
no ambiguity about which save belongs to which game:

- **PS1 (DuckStation)** — only the **Separate Card Per Game** mode (each
  game is its own memory card file)
- **PS2 (PCSX2)** — only **Folder Memory Card** mode (each game is its own
  subfolder)
- **PS3 (RPCS3)** — every installed title's savedata, resolved from
  RPCS3's own `games.yml`

Save/title names are resolved to real game titles (not just serial
numbers) via the same lookup Hydra's own ROM-import feature uses. Backup
happens automatically while playing emulated games from your LaunchBox
library, plus a manual "PS" button with progress bar in Settings.

### Setup

1. Get a Yandex OAuth token:
   1. Go to [oauth.yandex.ru/client/new](https://oauth.yandex.ru/client/new/)
      (a regular Yandex account is enough — no developer account needed)
   2. Give the app any name you like
   3. Under **Platforms**, choose **Web services**
   4. For **Redirect URI**, enter `https://oauth.yandex.ru/verification_code`
      — this is Yandex's own placeholder redirect; instead of trying to
      reach a real server, it just displays the token directly on the page
   5. Under **Data access**, search for "Disk" and grant **Yandex.Disk →
      Write access to Disk**
   6. Create the app, then copy the **ClientID** shown on its page
   7. Visit (with your own ClientID):
      `https://oauth.yandex.ru/authorize?response_type=token&client_id=<ClientID>`
   8. Approve access — the token appears right on the page
2. Paste that token into **Settings → Cloud Storage** in the app — that's
   the only configuration needed for the backup feature itself

The token doesn't expire on its own — no need to repeat this unless you
revoke access yourself from your Yandex account's app permissions page.

### Configuration for the rest of the app (game catalogue, etc.)

The parts of Hydra unrelated to this fork (the game catalogue, search,
etc.) talk to Hydra's own backend, which this fork doesn't replace or
include. Copy `.env.example` to `.env` and fill in the endpoints yourself
if you want that part working too — see the comments in that file for
details. Left blank, the app still builds and runs fine; only the
catalogue/search functionality won't work.

### Development notes

All of this feature's code — architecture, ~30+ files, the emulator save
handling, translations for all 33 languages Hydra supports — was written
in pair with **Claude** (Anthropic), across one long session covering
initial design through final debugging and multiple rounds of independent
code review.

## License

Hydra is licensed under the [MIT License](LICENSE).
