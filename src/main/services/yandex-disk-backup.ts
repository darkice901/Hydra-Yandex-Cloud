import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import crypto from "node:crypto";
import * as tar from "tar";
import axios from "axios";
import { WindowManager } from "./window-manager";
import type {
  Game,
  GameShop,
  UserPreferences,
  UnlockedAchievement,
  CloudBackupEntry as CloudStorageBackupEntry,
  CloudStorageUsage,
} from "@types";
import {
  db,
  gamesSublevel,
  levelKeys,
  gameAchievementsSublevel,
} from "@main/level";
import { logger } from "./logger";
import { Notification } from "electron";
import { t } from "i18next";
import { Ludusavi } from "./ludusavi";
import { SystemPath } from "./system-path";
import { BackupMetadataService } from "./backup-metadata";
import { NativeAddon } from "./native-addon";
import {
  getEmulatorConfig,
  resolvePs1MemcardFiles,
  readGamesYml,
  rpcs3ConfigRoots,
  listPs1Saves,
  fetchShopDetailsForSkus,
  normalizeSku,
  duckstationMemcardDirCandidates,
  pcsx2MemcardDirCandidates,
  duckstationConfigCandidates,
  findExistingConfig,
  extractSkuFromSaveFolder,
  isSystemSaveFolder,
  KNOWN_BINARIES,
} from "./emulators";

const YANDEX_DISK_API = "https://cloud-api.yandex.net/v1/disk";
const YANDEX_UPLOAD_API =
  "https://cloud-api.yandex.net/v1/disk/resources/upload";

/** Signatures for the "skip if unchanged" check on emulator saves, keyed
 * by "{system}:{identifier}". Self-contained (not registered in Hydra's
 * shared levelKeys.ts) since emulator saves aren't tied to a Game record
 * the way regular backups are. */
const emulatorSignaturesSublevel = db.sublevel<string, string>(
  "yandexDiskEmulatorSignatures",
  { valueEncoding: "utf8" }
);

/** Short requests: token/account checks, status pings. */
const REQUEST_TIMEOUT_SHORT_MS = 10_000;
/** Default requests: list/create/delete/get-download-url metadata calls. */
const REQUEST_TIMEOUT_DEFAULT_MS = 15_000;
/** Requests that transfer a file body (upload/download). */
const REQUEST_TIMEOUT_TRANSFER_MS = 120_000;
/** Page size for the flat file-listing endpoint used by listAllBackups(). */
const LIST_BACKUPS_PAGE_SIZE = 200;
/** Safety cap on how many items listAllBackups() will page through. */
const LIST_BACKUPS_MAX_OFFSET = 5_000;

export interface YandexBackupEntry {
  path: string;
  name: string;
  created: string;
  modified: string;
  size: number;
  type: string;
}

const RETRY_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1000;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export class YandexDiskBackup {
  /** Retries a network call up to RETRY_ATTEMPTS times with a short delay
   * in between, for transient failures (network blips, timeouts, 5xx).
   * Never retries 4xx client errors (bad token, not found, ...) — trying
   * again won't fix those. */
  private static async withRetry<T>(fn: () => Promise<T>): Promise<T> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++) {
      try {
        return await fn();
      } catch (err: any) {
        lastError = err;
        const status = err?.response?.status;
        // 429 is a 4xx, but unlike the others in that range it's
        // explicitly transient — the whole point of "too many requests"
        // is "try again shortly", not "this request is fundamentally
        // wrong". Treat it like a 5xx/network error, not a permanent
        // client error.
        const isPermanentClientError =
          typeof status === "number" &&
          status >= 400 &&
          status < 500 &&
          status !== 429;

        if (isPermanentClientError || attempt === RETRY_ATTEMPTS) throw err;

        logger.warn(
          `[YandexDisk] Request failed (attempt ${attempt}/${RETRY_ATTEMPTS}), retrying...`,
          err
        );

        // Respect Retry-After if the server sent one (common on 429s),
        // falling back to the usual escalating delay otherwise.
        const retryAfterHeader = err?.response?.headers?.["retry-after"];
        const retryAfterMs = retryAfterHeader
          ? Number(retryAfterHeader) * 1000
          : null;
        await sleep(
          retryAfterMs && Number.isFinite(retryAfterMs)
            ? retryAfterMs
            : RETRY_DELAY_MS * attempt
        );
      }
    }

    throw lastError;
  }

  private static async getPrefs(): Promise<UserPreferences | null> {
    try {
      return await db.get<string, UserPreferences | null>(
        levelKeys.userPreferences,
        {
          valueEncoding: "json",
        }
      );
    } catch {
      return null;
    }
  }

  public static async validateToken(token: string): Promise<boolean> {
    try {
      const response = await axios.get(YANDEX_DISK_API, {
        headers: { Authorization: `OAuth ${token}` },
        timeout: REQUEST_TIMEOUT_SHORT_MS,
      });
      return response.status === 200;
    } catch {
      return false;
    }
  }

  /** Remote directory paths already confirmed to exist this app run.
   * ensureRemoteDir() only needs to actually hit the network the very
   * first time for a given game — after that, the directory can never
   * disappear on its own, so re-checking it on every single backup
   * (which happens a lot: on exit, every 30 min during play, manual,
   * bulk-backup-all) is pure wasted requests. */
  private static readonly knownRemoteDirs = new Set<string>();

  private static async ensureRemoteDir(
    token: string,
    remotePath: string
  ): Promise<void> {
    if (this.knownRemoteDirs.has(remotePath)) return;

    const parts = remotePath.replace("disk:/", "").split("/").filter(Boolean);
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      const fullPath = `disk:/${current}`;
      if (this.knownRemoteDirs.has(fullPath)) continue;

      try {
        await this.withRetry(() =>
          axios.put(`${YANDEX_DISK_API}/resources`, null, {
            params: { path: fullPath },
            headers: { Authorization: `OAuth ${token}` },
            timeout: REQUEST_TIMEOUT_SHORT_MS,
          })
        );
      } catch (err: any) {
        if (err?.response?.status !== 409) {
          // 409 means already exists, which is fine
          throw err;
        }
      }

      this.knownRemoteDirs.add(fullPath);
    }
  }

  /** Attaches arbitrary small key/value metadata directly to a Yandex Disk
   * resource. Values come back for free in listing responses (see
   * listAllBackups), so this is how backup metadata is now stored —
   * no separate sidecar file to upload or download. */
  private static async setResourceCustomProperties(
    token: string,
    remotePath: string,
    customProperties: Record<string, string | number | null>
  ): Promise<void> {
    await this.withRetry(() =>
      axios.patch(
        `${YANDEX_DISK_API}/resources`,
        { custom_properties: customProperties },
        {
          params: { path: remotePath },
          headers: { Authorization: `OAuth ${token}` },
          timeout: REQUEST_TIMEOUT_DEFAULT_MS,
        }
      )
    );
  }

  private static async uploadFile(
    token: string,
    localPath: string,
    remotePath: string,
    onProgress?: (percent: number) => void
  ): Promise<void> {
    // Stream the file instead of reading it fully into memory — for large
    // save backups (screenshots, videos, big save states, ...) buffering
    // the whole archive in a Buffer can spike memory noticeably.
    const { size } = fs.statSync(localPath);

    // Fetch a fresh upload URL AND do the PUT inside the same retry
    // attempt. Yandex's upload URLs are short-lived/one-shot — reusing
    // one across retries would just fail again with the same (or a
    // confusing) error, silently defeating the whole point of retrying.
    // A fresh read stream per attempt too, since streams are single-use.
    await this.withRetry(async () => {
      const { data } = await axios.get(YANDEX_UPLOAD_API, {
        params: { path: remotePath, overwrite: true },
        headers: { Authorization: `OAuth ${token}` },
        timeout: REQUEST_TIMEOUT_DEFAULT_MS,
      });

      return axios.put(data.href, fs.createReadStream(localPath), {
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": size,
        },
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
        timeout: REQUEST_TIMEOUT_TRANSFER_MS,
        onUploadProgress: (progressEvent) => {
          if (onProgress && progressEvent.total) {
            onProgress(
              Math.round((progressEvent.loaded / progressEvent.total) * 100)
            );
          }
        },
      });
    });
  }

  private static async downloadFile(
    token: string,
    remotePath: string,
    localPath: string
  ): Promise<void> {
    // Same reasoning as uploadFile above: fetch a fresh download URL on
    // every retry attempt instead of reusing a possibly expired/one-shot
    // one, and create a fresh write stream each time too.
    await this.withRetry(
      () =>
        new Promise<void>((resolve, reject) => {
          axios
            .get(`${YANDEX_DISK_API}/resources/download`, {
              params: { path: remotePath },
              headers: { Authorization: `OAuth ${token}` },
              timeout: REQUEST_TIMEOUT_DEFAULT_MS,
            })
            .then(({ data }) =>
              axios.get(data.href, {
                responseType: "stream",
                timeout: REQUEST_TIMEOUT_TRANSFER_MS,
              })
            )
            .then((response) => {
              const writer = fs.createWriteStream(localPath);
              response.data.pipe(writer);
              writer.on("finish", () => resolve());
              writer.on("error", reject);
              response.data.on("error", reject);
            })
            .catch(reject);
        })
    );
  }

  private static getRemoteGameDir(game: Game): string {
    return `disk:/HydraBackups/${game.shop}/${game.objectId}`;
  }

  public static async listBackups(
    game: Pick<Game, "objectId" | "shop">
  ): Promise<YandexBackupEntry[]> {
    const prefs = await this.getPrefs();
    const token = prefs?.yandexDiskToken;
    if (!token) return [];

    try {
      const remotePath = `disk:/HydraBackups/${game.shop}/${game.objectId}`;
      const { data } = await this.withRetry(() =>
        axios.get(`${YANDEX_DISK_API}/resources`, {
          params: { path: remotePath, limit: 100, sort: "-modified" },
          headers: { Authorization: `OAuth ${token}` },
          timeout: REQUEST_TIMEOUT_DEFAULT_MS,
        })
      );

      const items: YandexBackupEntry[] = (data._embedded?.items ?? [])
        .filter((item: any) => item.name.endsWith(".tar.gz"))
        .map((item: any) => ({
          path: item.path,
          name: item.name,
          created: item.created,
          modified: item.modified,
          size: item.size ?? 0,
          type: item.type,
        }));

      return items.sort((a, b) => b.modified.localeCompare(a.modified));
    } catch (err: any) {
      if (err?.response?.status === 404) return [];
      logger.error("[YandexDisk] listBackups error", err);
      return [];
    }
  }

  /** Guards against two concurrent backups for the same game racing each
   * other (e.g. rapid close/relaunch) and stepping on each other's
   * retention count. */
  private static readonly backupsInProgress = new Set<string>();

  /** Guards against spamming this notification on every single game close
   * for an entire play session if the token stays broken — reset once
   * the user reconnects (see updateSettings()). */
  private static tokenInvalidNotifiedThisSession = false;

  /** Called when the user (re)connects a token — allows the "token
   * expired" notification to fire again in the future if this new token
   * later gets revoked too, instead of staying silenced forever after
   * the first time. */
  public static resetTokenInvalidNotification(): void {
    this.tokenInvalidNotifiedThisSession = false;
  }

  public static async backupOnGameExit(game: Game): Promise<void> {
    const prefs = await this.getPrefs();
    if (!prefs?.yandexDiskBackupEnabled) return;

    try {
      await this.performBackup(game);
    } catch (err) {
      if (
        err instanceof Error &&
        (err.message === "BACKUP_ALREADY_IN_PROGRESS" ||
          err.message === "BACKUP_NOT_ENABLED")
      ) {
        return;
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const status = (err as any)?.response?.status;
      if (
        (status === 401 || status === 403) &&
        !this.tokenInvalidNotifiedThisSession
      ) {
        this.tokenInvalidNotifiedThisSession = true;
        try {
          new Notification({
            title: "Yandex Disk",
            body: t("yandex_disk_token_expired", {
              ns: "settings",
              defaultValue: "Token no longer works — reconnect",
            }),
          }).show();
        } catch (notifyErr) {
          // Notification API can fail in unusual environments — the
          // backup failure itself is still logged below regardless.
          logger.warn(
            "[YandexDisk] Failed to show token-expired notification",
            notifyErr
          );
        }
      }

      logger.error("[YandexDisk] backupOnGameExit error", err);
    }
  }

  /**
   * Runs a backup for the given game right now and lets failures propagate
   * to the caller — used by the manual "Backup now" IPC handler, so the UI
   * can actually tell success from failure. backupOnGameExit() above wraps
   * the same logic but swallows errors, since it's a fire-and-forget call
   * on game exit and must never disrupt normal gameplay.
   */
  public static async backupNow(game: Game): Promise<void> {
    await this.performBackup(game);
  }

  /** Content-based signature of a save-file directory — hashes each
   * file's actual bytes (streamed, not loaded fully into memory) rather
   * than relying on mtime. Ludusavi copies save files into a fresh,
   * uniquely-named temp directory on every single backup, so mtime in
   * that copy always reflects "just now" — comparing mtimes across
   * backups would never match even when the real save content is
   * byte-for-byte identical. Content hashing is the only reliable way
   * to tell "did the save actually change" here. Returns null on any
   * read error — callers should treat that as "assume changed" (never
   * skip a backup just because we couldn't compute the fingerprint). */
  private static async computeSaveSignature(
    dirPath: string
  ): Promise<string | null> {
    try {
      const files: string[] = [];

      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const fullPath = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(fullPath);
          } else {
            files.push(fullPath);
          }
        }
      };

      walk(dirPath);
      files.sort();

      const hash = crypto.createHash("sha256");
      for (const file of files) {
        hash.update(path.relative(dirPath, file));
        await new Promise<void>((resolve, reject) => {
          const stream = fs.createReadStream(file);
          stream.on("data", (chunk) => hash.update(chunk));
          stream.on("end", () => resolve());
          stream.on("error", reject);
        });
      }

      return hash.digest("hex");
    } catch {
      return null;
    }
  }

  /** fs.rmSync wrapped for use in `finally` blocks cleaning up temp
   * files/dirs — force:true already suppresses "doesn't exist", but a
   * genuinely locked/permission-denied file could still throw. Letting
   * that escape a `finally` would replace whatever real error the try
   * block was already propagating, so just log it instead. */
  private static safeRmSync(
    targetPath: string,
    options: { recursive?: boolean } = {}
  ): void {
    try {
      fs.rmSync(targetPath, { ...options, force: true });
    } catch (err) {
      logger.warn(
        `[YandexDisk] Failed to clean up temp path ${targetPath} (non-fatal)`,
        err
      );
    }
  }

  /** Same streaming-hash idea as computeSaveSignature(), but for a single
   * file — used for the "skip if unchanged" check on PS1 memory card
   * files, which are one file each rather than a directory. */
  private static async hashFileContent(
    filePath: string
  ): Promise<string | null> {
    try {
      const hash = crypto.createHash("sha256");
      await new Promise<void>((resolve, reject) => {
        const stream = fs.createReadStream(filePath);
        stream.on("data", (chunk) => hash.update(chunk));
        stream.on("end", () => resolve());
        stream.on("error", reject);
      });
      return hash.digest("hex");
    } catch {
      return null;
    }
  }

  private static async performBackup(game: Game): Promise<void> {
    const prefs = await this.getPrefs();
    if (!prefs?.yandexDiskToken) {
      throw new Error("BACKUP_NOT_ENABLED");
    }

    const backupKey = `${game.shop}:${game.objectId}`;
    if (this.backupsInProgress.has(backupKey)) {
      throw new Error("BACKUP_ALREADY_IN_PROGRESS");
    }
    this.backupsInProgress.add(backupKey);

    const token = prefs.yandexDiskToken;
    const maxBackups = prefs.yandexDiskMaxBackups ?? 3;
    const tmpDir = os.tmpdir();

    // Unique per-call local file prefix — includes shop+objectId+high-res
    // timestamp so two backups (different games, or the same game backed
    // up twice in quick succession) never collide on the same temp file,
    // even when they land in the same wall-clock second.
    const localFilePrefix = `hydra-ydisk-${game.shop}-${game.objectId}-${Date.now()}`;
    const ludusaviTmpPath = path.join(tmpDir, localFilePrefix);
    const archivePath = path.join(tmpDir, `${localFilePrefix}.tar.gz`);

    try {
      // Run Ludusavi backup to a temp directory
      fs.mkdirSync(ludusaviTmpPath, { recursive: true });

      const ludusaviResult = await Ludusavi.backupGame(
        game.shop,
        game.objectId,
        ludusaviTmpPath,
        game.winePrefixPath
      );

      const saveSignature = await this.computeSaveSignature(ludusaviTmpPath);
      if (
        saveSignature &&
        game.yandexDiskLastBackupSignature &&
        saveSignature === game.yandexDiskLastBackupSignature
      ) {
        logger.info(
          `[YandexDisk] Skipping backup for ${game.title} — save files unchanged since last backup`
        );
        // Achievement progress can still change independently of save
        // files, so that part still runs.
        this.backupAchievements(game).catch((e) =>
          logger.warn("[YandexDisk] backupAchievements error", e)
        );
        return;
      }

      // Save Hydra metadata alongside Ludusavi backup files
      const metadata = BackupMetadataService.createMetadata(
        game,
        ludusaviResult
      );
      BackupMetadataService.writeMetadataToBackupDir(
        ludusaviTmpPath,
        metadata
      );

      // Create tar.gz — the remote-facing name stays timestamp-based (it's
      // just a display name in the backup manager), but the local temp path
      // is always the unique prefix above.
      const timestamp = new Date()
        .toISOString()
        .replace(/:/g, "-")
        .replace(/\..+/, "");
      const archiveName = `backup_${timestamp}.tar.gz`;

      await tar.c({ gzip: true, file: archivePath, cwd: ludusaviTmpPath }, [
        ".",
      ]);

      // Ensure remote dir exists
      const remoteDir = this.getRemoteGameDir(game);
      await this.ensureRemoteDir(token, remoteDir);

      // Upload
      const remotePath = `${remoteDir}/${archiveName}`;
      await this.uploadFile(token, archivePath, remotePath, (percent) => {
        WindowManager.sendToAppWindows("on-yandex-disk-backup-progress", {
          shop: game.shop,
          objectId: game.objectId,
          percent,
        });
      });

      // Attach metadata directly on the archive as custom_properties
      // instead of uploading a separate sidecar file. Yandex returns
      // custom_properties for free in the same listing call the cloud
      // storage manager already makes — so displaying game info for
      // hundreds of backups no longer needs one extra download per item.
      try {
        await this.setResourceCustomProperties(token, remotePath, {
          gameName: metadata.gameName,
          steamAppId: metadata.steamAppId,
          gameVersion: metadata.gameVersion ?? "",
          platform: metadata.platform,
          backupDate: metadata.backupDate,
          hostname: metadata.hostname ?? "",
        });
      } catch (metaErr) {
        logger.warn(
          "[YandexDisk] Failed to set metadata custom properties (non-fatal)",
          metaErr
        );
      }

      // Prune old backups — deleteBackupFile() removes both the archive and
      // its metadata sidecar, so retention doesn't leave orphaned sidecars
      // behind eating into the user's Yandex Disk quota. Failure here must
      // not mark an otherwise-successful backup as failed.
      try {
        const backups = await this.listBackups(game);
        if (backups.length > maxBackups) {
          const toDelete = backups.slice(maxBackups);
          for (const entry of toDelete) {
            try {
              await this.deleteBackupFile(entry.path);
            } catch (e) {
              logger.warn("[YandexDisk] Failed to delete old backup", e);
            }
          }
        }
      } catch (pruneErr) {
        logger.warn(
          "[YandexDisk] Failed to prune old backups (non-fatal)",
          pruneErr
        );
      }

      logger.info(`[YandexDisk] Backup complete for ${game.title}`);

      // A fresh backup exists now, so allow a future restore-on-startup
      // attempt again (see restoreGameOnStartup) even if one was already
      // marked as tried before. Also record the save signature, so the
      // next backup attempt can tell whether anything actually changed.
      try {
        const gameKey = levelKeys.game(game.shop, game.objectId);
        const current = await gamesSublevel.get(gameKey).catch(() => null);
        if (current) {
          await gamesSublevel.put(gameKey, {
            ...current,
            yandexDiskRestoreAttempted: false,
            yandexDiskLastBackupSignature:
              saveSignature ?? current.yandexDiskLastBackupSignature,
          });
        }
      } catch (flagErr) {
        logger.warn(
          "[YandexDisk] Failed to update backup bookkeeping fields (non-fatal)",
          flagErr
        );
      }

      // Backup achievements in parallel (non-blocking)
      this.backupAchievements(game).catch((e) =>
        logger.warn("[YandexDisk] backupAchievements error", e)
      );
    } finally {
      // Always clean up local temp artifacts, whether the backup above
      // succeeded or threw partway through — otherwise every failed
      // attempt (network blip, expired token, Ludusavi error, ...) leaves
      // orphaned files/folders in the OS temp directory forever.
      this.backupsInProgress.delete(backupKey);
      this.safeRmSync(ludusaviTmpPath, { recursive: true });
      this.safeRmSync(archivePath);
    }
  }

  /** Same purpose as backupsInProgress above, but for restores: prevents
   * two concurrent restores for the same game (e.g. manual "Restore"
   * clicked right after app startup, racing checkAndRestoreOnStartup)
   * from both writing into the same live save directory at once. */
  private static readonly restoresInProgress = new Set<string>();

  public static async downloadAndRestoreBackup(
    game: Pick<Game, "objectId" | "shop" | "winePrefixPath">,
    remotePath: string
  ): Promise<void> {
    const prefs = await this.getPrefs();
    const token = prefs?.yandexDiskToken;
    if (!token) throw new Error("Yandex Disk token not configured");

    const restoreKey = `${game.shop}:${game.objectId}`;
    if (this.restoresInProgress.has(restoreKey)) {
      throw new Error("RESTORE_ALREADY_IN_PROGRESS");
    }
    this.restoresInProgress.add(restoreKey);

    const tmpDir = os.tmpdir();
    const archivePath = path.join(
      tmpDir,
      `hydra-restore-${game.objectId}-${Date.now()}.tar.gz`
    );
    const extractDir = path.join(tmpDir, `hydra-restore-extract-${Date.now()}`);

    try {
      fs.mkdirSync(extractDir, { recursive: true });

      await this.downloadFile(token, remotePath, archivePath);
      await tar.x({ file: archivePath, cwd: extractDir });

      await Ludusavi.restoreGame(
        game.shop,
        game.objectId,
        extractDir,
        game.winePrefixPath
      );

      // Check for cross-repack/emulator path compatibility
      const metadata =
        BackupMetadataService.readMetadataFromExtractDir(extractDir);
      if (metadata) {
        try {
          const currentPreview = await Ludusavi.backupGame(
            game.shop,
            game.objectId,
            null,
            game.winePrefixPath,
            true
          );
          const currentPaths = BackupMetadataService.extractSavePaths(
            currentPreview,
            game.objectId
          );
          const relocationResult = await BackupMetadataService.relocateSaves(
            metadata,
            currentPaths
          );
          if (relocationResult.relocated) {
            logger.info(
              `[YandexDisk] Relocated ${relocationResult.filesRelocated} save files: ` +
                `[${relocationResult.from.join(", ")}] → [${relocationResult.to.join(", ")}]`
            );
          }
        } catch (relocErr) {
          logger.warn(
            "[YandexDisk] Save relocation check failed (non-fatal)",
            relocErr
          );
        }
      }

      logger.info(`[YandexDisk] Restore complete for ${game.objectId}`);
    } finally {
      this.restoresInProgress.delete(restoreKey);
      this.safeRmSync(archivePath);
      this.safeRmSync(extractDir, { recursive: true });
    }
  }

  /**
   * Backs up every game in the local library right now, in small
   * concurrent batches (uploads are heavier than the startup preview
   * checks, so a lower concurrency than checkAndRestoreOnStartup's is
   * used here). Used by the "Backup all" button in the Cloud Storage
   * settings section. Requires only a connected token — unlike the
   * automatic on-exit/periodic path, this manual bulk action doesn't
   * depend on the "auto-backup on exit" toggle.
   */
  public static async backupAllGames(
    onProgress?: (done: number, total: number) => void
  ): Promise<{ total: number; succeeded: number; failed: number }> {
    const allGames = await gamesSublevel.values().all();
    const activeGames = allGames.filter((game) => !game.isDeleted);

    let succeeded = 0;
    let failed = 0;
    let done = 0;

    const CONCURRENCY = 3;
    for (let i = 0; i < activeGames.length; i += CONCURRENCY) {
      const batch = activeGames.slice(i, i + CONCURRENCY);
      const results = await Promise.allSettled(
        batch.map((game) => this.backupNow(game))
      );

      for (const [index, result] of results.entries()) {
        done++;
        if (result.status === "fulfilled") {
          succeeded++;
        } else {
          failed++;
          logger.warn(
            `[YandexDisk] Bulk backup failed for ${batch[index].title}`,
            result.reason
          );
        }
        onProgress?.(done, activeGames.length);
      }
    }

    return { total: activeGames.length, succeeded, failed };
  }

  // ---- Emulator saves (PS1/PS2/PS3) ----
  //
  // These don't map onto a single Game record the way normal PC saves do:
  // a PS1/PS2 memory card is a shared container that can hold saves for
  // several different games at once, so there's no single "objectId" to
  // attach a backup to. Each memory card file (PS1/PS2) or PS3 title gets
  // its own backup slot under a dedicated remote prefix, independent of
  // the regular per-game backup flow above. Simple approach: back up the
  // whole memory card file / savedata folder as-is — no parsing of the
  // internal per-save structure (that's what Hydra's own paid cloud sync
  // already does, in far more detail, for PS1/PS2 only).

  /** Checks whether the given emulator's process is currently running.
   * Used before restore (restoring over a card/save the emulator has
   * open risks it getting silently overwritten by the emulator's own
   * next autosave, undoing the restore) and to explain benign read/write
   * failures during backup more clearly. Fails open (returns false) if
   * the process list can't be read — blocking backups on an uncertain
   * signal would be worse than occasionally attempting one it didn't
   * strictly need to. */
  private static async isEmulatorRunning(
    system: "ps1" | "ps2" | "ps3"
  ): Promise<boolean> {
    try {
      const known = KNOWN_BINARIES[system];
      const names = new Set(
        [...known.windowsNames, ...known.linuxNames].map((n) =>
          n.toLowerCase()
        )
      );

      const processes = await NativeAddon.listProcesses();
      return processes.some((p) => {
        const exeName = p.exe ? path.basename(p.exe).toLowerCase() : null;
        const procName = p.name ? p.name.toLowerCase() : null;
        return (
          (exeName !== null && names.has(exeName)) ||
          (procName !== null && names.has(procName))
        );
      });
    } catch {
      return false;
    }
  }

  private static getEmulatorRemoteDir(
    system: "ps1" | "ps2" | "ps3" | "ps2-folder",
    identifier: string
  ): string {
    return `disk:/HydraBackups/_emulators/${system}/${identifier}`;
  }

  /** Same idea as listBackups(), but for an arbitrary remote directory
   * instead of a specific game's — emulator saves aren't tied to one
   * Game record, so there's no (shop, objectId) pair to key off of. */
  private static async listBackupsAtPath(
    remotePath: string
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): Promise<any[]> {
    const token = await this.getToken();
    if (!token) return [];

    try {
      const { data } = await this.withRetry(() =>
        axios.get(`${YANDEX_DISK_API}/resources`, {
          params: { path: remotePath, limit: 100, sort: "-modified" },
          headers: { Authorization: `OAuth ${token}` },
          timeout: REQUEST_TIMEOUT_DEFAULT_MS,
        })
      );

      return (data._embedded?.items ?? []).filter(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (item: any) => item.type === "file"
      );
    } catch (err: any) {
      if (err?.response?.status === 404) return [];
      logger.warn(
        `[YandexDisk] listBackupsAtPath failed for ${remotePath}`,
        err
      );
      return [];
    }
  }

  /** Backs up a single file as-is — used for PS1/PS2 memory cards, which
   * are already one file each, so there's nothing to archive. */
  private static async backupEmulatorFile(
    token: string,
    maxBackups: number,
    system: "ps1",
    filePath: string
  ): Promise<void> {
    // Only the basename, and only strip path separators — DuckStation's
    // "Separate Card Per Game (Title)" mode names cards after the game's
    // own title (e.g. "Final Fantasy VII.mcd", spaces and all), and this
    // same identifier is later used as the exact filename to restore to.
    // Stripping anything beyond literal path separators (which would
    // otherwise be misread as extra directory nesting on the remote
    // side) would restore a differently-named file than the one
    // DuckStation actually expects for that game.
    const identifier = path.basename(filePath).replace(/[\\/]/g, "_");
    const remoteDir = this.getEmulatorRemoteDir(system, identifier);
    const lockKey = `emulator:${system}:${identifier}`;
    if (this.backupsInProgress.has(lockKey)) return;
    this.backupsInProgress.add(lockKey);

    try {
      const signatureKey = `${system}:${identifier}`;
      const signature = await this.hashFileContent(filePath);
      if (signature) {
        const prior = await emulatorSignaturesSublevel
          .get(signatureKey)
          .catch(() => null);
        if (prior === signature) {
          logger.info(
            `[YandexDisk] Skipping backup for ${system} card ${identifier} — unchanged`
          );
          return;
        }
      }

      await this.ensureRemoteDir(token, remoteDir);

      const timestamp = new Date()
        .toISOString()
        .replace(/:/g, "-")
        .replace(/\..+/, "");
      const ext = path.extname(filePath);
      // identifier already includes the extension (it's also the exact
      // filename restore writes back to disk, so it can't be stripped
      // there) — only strip it here, for the timestamped upload name
      // itself, to avoid it appearing twice (e.g. "Mcd001.ps2_....ps2").
      const baseName = identifier.endsWith(ext)
        ? identifier.slice(0, -ext.length)
        : identifier;
      const remotePath = `${remoteDir}/${baseName}_${timestamp}${ext}`;

      await this.uploadFile(token, filePath, remotePath);

      if (signature) {
        await emulatorSignaturesSublevel
          .put(signatureKey, signature)
          .catch(() => {});
      }

      // Peek inside the card and record which games' saves it actually
      // contains — a single PS1 memory card can hold several, so the
      // card's own file name alone doesn't answer "which game is this".
      // Reuses Hydra's own memory-card reader (the same one behind the
      // paid Hydra Cloud save browser) to get the SKUs, then resolves
      // those to real titles via the same lookup the ROM-import flow
      // uses — falling back to the bare SKU/identifier for anything
      // unresolved (offline, or a game Hydra's catalogue doesn't
      // recognize), so a failed lookup never means losing track of the
      // save entirely.
      try {
        const cardInfo = await listPs1Saves(filePath);

        const saves = cardInfo?.saves ?? [];

        const uniqueSkus = Array.from(
          new Set(
            saves
              .map((save) => save.sku)
              .filter((value): value is string => Boolean(value))
          )
        );
        const lookup =
          uniqueSkus.length > 0
            ? await fetchShopDetailsForSkus(uniqueSkus)
            : new Map();

        const names = saves
          .map((save) => {
            if (!save.sku) return save.identifier;
            return lookup.get(normalizeSku(save.sku))?.data?.title ?? save.sku;
          })
          .filter((value): value is string => Boolean(value));

        if (names.length > 0) {
          await this.setResourceCustomProperties(token, remotePath, {
            contains: Array.from(new Set(names)).slice(0, 20).join(", "),
          });
        }
      } catch (metaErr) {
        logger.warn(
          "[YandexDisk] Failed to read memory card contents (non-fatal)",
          metaErr
        );
      }

      try {
        const backups = await this.listBackupsAtPath(remoteDir);
        if (backups.length > maxBackups) {
          for (const entry of backups.slice(maxBackups)) {
            try {
              await this.deleteBackupFile(entry.path);
            } catch (e) {
              logger.warn(
                "[YandexDisk] Failed to delete old emulator backup",
                e
              );
            }
          }
        }
      } catch (pruneErr) {
        logger.warn(
          "[YandexDisk] Failed to prune emulator backups (non-fatal)",
          pruneErr
        );
      }

      logger.info(`[YandexDisk] Backed up ${system} memory card ${identifier}`);
    } finally {
      this.backupsInProgress.delete(lockKey);
    }
  }

  /** Backs up a whole folder as a tar.gz — used for PS3 savedata, where
   * each title has its own directory (unlike PS1/PS2's shared cards). */
  private static async backupEmulatorFolder(
    token: string,
    maxBackups: number,
    system: "ps3" | "ps2-folder",
    identifier: string,
    folderPath: string,
    friendlyName?: string | null
  ): Promise<void> {
    const remoteDir = this.getEmulatorRemoteDir(system, identifier);
    const lockKey = `emulator:${system}:${identifier}`;
    if (this.backupsInProgress.has(lockKey)) return;
    this.backupsInProgress.add(lockKey);

    const archivePath = path.join(
      os.tmpdir(),
      `hydra-emu-${system}-${identifier.replace(/[^a-zA-Z0-9_.-]/g, "_")}-${Date.now()}.tar.gz`
    );

    try {
      const signatureKey = `${system}:${identifier}`;
      const signature = await this.computeSaveSignature(folderPath);
      if (signature) {
        const prior = await emulatorSignaturesSublevel
          .get(signatureKey)
          .catch(() => null);
        if (prior === signature) {
          logger.info(
            `[YandexDisk] Skipping backup for ${system} folder ${identifier} — unchanged`
          );
          return;
        }
      }

      await tar.c(
        { gzip: true, file: archivePath, cwd: path.dirname(folderPath) },
        [path.basename(folderPath)]
      );

      await this.ensureRemoteDir(token, remoteDir);

      const timestamp = new Date()
        .toISOString()
        .replace(/:/g, "-")
        .replace(/\..+/, "");
      const remotePath = `${remoteDir}/backup_${timestamp}.tar.gz`;

      await this.uploadFile(token, archivePath, remotePath);

      if (signature) {
        await emulatorSignaturesSublevel
          .put(signatureKey, signature)
          .catch(() => {});
      }

      if (friendlyName) {
        try {
          await this.setResourceCustomProperties(token, remotePath, {
            contains: friendlyName,
          });
        } catch (metaErr) {
          logger.warn(
            "[YandexDisk] Failed to attach PS3 title name (non-fatal)",
            metaErr
          );
        }
      }

      try {
        const backups = await this.listBackupsAtPath(remoteDir);
        if (backups.length > maxBackups) {
          for (const entry of backups.slice(maxBackups)) {
            try {
              await this.deleteBackupFile(entry.path);
            } catch (e) {
              logger.warn(
                "[YandexDisk] Failed to delete old emulator backup",
                e
              );
            }
          }
        }
      } catch (pruneErr) {
        logger.warn(
          "[YandexDisk] Failed to prune emulator backups (non-fatal)",
          pruneErr
        );
      }

      logger.info(`[YandexDisk] Backed up ${system} folder for ${identifier}`);
    } finally {
      this.backupsInProgress.delete(lockKey);
      this.safeRmSync(archivePath);
    }
  }

  /** Reads DuckStation's Card1Type/Card2Type + Card1Path/Card2Path from
   * its ini, resolving the full path of any memory-card SLOT configured
   * as "Shared" (all games sharing one card — the same multi-game-per-
   * file ambiguity we dropped support for on the PS2 side). Per-game
   * slots ("PerGame"/"PerGameTitle") aren't included here — those are
   * exactly what we DO want to back up. */
  private static async readDuckstationSharedCardPaths(): Promise<Set<string>> {
    const iniPath = findExistingConfig(duckstationConfigCandidates());
    if (!iniPath) return new Set();

    const shared = new Set<string>();
    const root = path.dirname(iniPath);

    try {
      const content = await fs.promises.readFile(iniPath, "utf-8");
      let inMemoryCards = false;
      const values: Record<string, string> = {};

      for (const line of content.split(/\r?\n/)) {
        const section = line.match(/^\s*\[(.+?)\]\s*$/);
        if (section) {
          inMemoryCards = section[1].toLowerCase() === "memorycards";
          continue;
        }
        if (!inMemoryCards) continue;
        const kv = line.match(/^\s*([A-Za-z0-9]+)\s*=\s*(.+?)\s*$/);
        if (kv) values[kv[1]] = kv[2];
      }

      for (const slot of [1, 2]) {
        if (values[`Card${slot}Type`] !== "Shared") continue;
        const rawPath =
          values[`Card${slot}Path`] ?? `memcards/shared_card_${slot}.mcd`;
        const fullPath = path.isAbsolute(rawPath)
          ? rawPath
          : path.join(root, rawPath);
        shared.add(path.normalize(fullPath));
      }
    } catch {
      return new Set();
    }

    return shared;
  }

  /** Backs up every detected PS1 (DuckStation) memory card file that
   * belongs to a "Separate Card Per Game" slot — see
   * readDuckstationSharedCardPaths() for why plain Shared cards are
   * excluded. Simple approach beyond that filtering — the whole card
   * file as-is, no per-save parsing. */
  public static async backupEmulatorMemoryCards(
    onItemDone?: () => void
  ): Promise<void> {
    const prefs = await this.getPrefs();
    if (!prefs?.yandexDiskToken) return;
    const token = prefs.yandexDiskToken;
    const maxBackups = prefs.yandexDiskMaxBackups ?? 3;

    // PS2 (PCSX2) is deliberately NOT handled here anymore — a single
    // shared .ps2 file mixing several games' saves together is exactly
    // the ambiguity Folder Memory Card mode (see backupPs2FolderCards())
    // solves by giving every game its own folder. TODO: surface a hint
    // in Settings nudging PS2 users still on the single-file mode to
    // switch to Folder Memory Card.
    const system = "ps1" as const;

    try {
      const config = await getEmulatorConfig(system);
      const allFiles = await resolvePs1MemcardFiles(config.executablePath);

      const sharedPaths = await this.readDuckstationSharedCardPaths();
      const files = allFiles.filter(
        (f) => !sharedPaths.has(path.normalize(f))
      );

      if (files.length === 0 && allFiles.length > 0) {
        logger.info(
          "[YandexDisk] Found PS1 memory card(s), but the configured " +
            "slot(s) are set to Shared — enable Separate Card Per Game " +
            "in DuckStation (Settings > Memory Cards) to back them up."
        );
      }

      // Two DIFFERENT real card files that happen to share a name (e.g.
      // one from an INI-overridden folder, one from the default folder)
      // would otherwise silently map to the same remote backup slot and
      // mix their histories together. We deliberately don't try to
      // auto-disambiguate this (a path-derived suffix would break
      // restoring onto a fresh machine, where paths differ anyway) —
      // just surface it loudly so it doesn't happen invisibly.
      const seenPaths = new Map<string, string>();
      for (const filePath of files) {
        const base = path.basename(filePath);
        const prior = seenPaths.get(base);
        if (prior && prior !== filePath) {
          logger.warn(
            `[YandexDisk] Two different ${system} memory card files share ` +
              `the name "${base}" (${prior} and ${filePath}) — their cloud ` +
              `backup histories will overlap. Rename one of them to back ` +
              `both up separately.`
          );
        }
        seenPaths.set(base, filePath);
      }

      for (const filePath of files) {
        try {
          await this.backupEmulatorFile(token, maxBackups, system, filePath);
        } catch (err) {
          const runningHint = (await this.isEmulatorRunning(system))
            ? " (DuckStation is currently running — this is likely just the file being briefly busy, will retry next cycle)"
            : "";
          logger.warn(
            `[YandexDisk] Failed to back up ${system} memory card ${filePath}${runningHint}`,
            err
          );
        } finally {
          onItemDone?.();
        }
      }
    } catch (err) {
      logger.warn(
        `[YandexDisk] backupEmulatorMemoryCards failed for ${system}`,
        err
      );
    }
  }

  /** Finds PCSX2 "Folder Memory Card" games — an official PCSX2 mode
   * where a card slot is a directory (e.g. "MyCard/") containing one
   * subfolder per game (named by serial, e.g. "SLUS-20312/"), instead of
   * a single .ps2 file. The regular file-based scan above only looks at
   * files, so it never sees these — this is a separate detection pass. */
  private static findPs2FolderCardGames(
    executablePath: string | null
  ): { cardSlot: string; gameFolder: string; fullPath: string }[] {
    const results: { cardSlot: string; gameFolder: string; fullPath: string }[] =
      [];

    for (const dir of pcsx2MemcardDirCandidates(executablePath)) {
      if (!fs.existsSync(dir)) continue;

      let cardSlots: fs.Dirent[];
      try {
        cardSlots = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const slot of cardSlots) {
        if (!slot.isDirectory()) continue;
        const slotPath = path.join(dir, slot.name);

        let gameFolders: fs.Dirent[];
        try {
          gameFolders = fs.readdirSync(slotPath, { withFileTypes: true });
        } catch {
          continue;
        }

        for (const gameFolder of gameFolders) {
          if (!gameFolder.isDirectory()) continue;
          if (isSystemSaveFolder(gameFolder.name)) continue;
          results.push({
            cardSlot: slot.name,
            gameFolder: gameFolder.name,
            fullPath: path.join(slotPath, gameFolder.name),
          });
        }
      }
    }

    return results;
  }

  /** Backs up every PCSX2 Folder Memory Card game — each game's own
   * subfolder is archived separately, so (unlike a single-file shared
   * card) restoring one game here never touches any other game's save. */
  public static async backupPs2FolderCards(
    onItemDone?: () => void
  ): Promise<void> {
    const prefs = await this.getPrefs();
    if (!prefs?.yandexDiskToken) return;
    const token = prefs.yandexDiskToken;
    const maxBackups = prefs.yandexDiskMaxBackups ?? 3;

    try {
      const config = await getEmulatorConfig("ps2");
      const games = this.findPs2FolderCardGames(config.executablePath);
      if (games.length === 0) return;

      // The on-card folder name isn't a clean SKU by itself — PCSX2's
      // Folder Memory Card mode mirrors the PS2's own internal save
      // naming, which is a region marker + serial + trailing game-title
      // abbreviation all run together (e.g. "BASLUS-20873SH4" for Silent
      // Hill 4). extractSkuFromSaveFolder() is the same parser already
      // used for regular .ps2 file-card saves — reusing it here instead
      // of normalizing the raw folder name directly, which would leave
      // that extra region/title cruft in and never match anything.
      const skuByFolder = new Map<string, string>();
      for (const game of games) {
        const sku = extractSkuFromSaveFolder(game.gameFolder);
        if (sku) skuByFolder.set(game.gameFolder, sku);
      }

      const uniqueSkus = Array.from(new Set(skuByFolder.values()));
      const lookup =
        uniqueSkus.length > 0
          ? await fetchShopDetailsForSkus(uniqueSkus)
          : new Map();

      for (const game of games) {
        const identifier = `${game.cardSlot}__${game.gameFolder}`.replace(
          /[^a-zA-Z0-9_.-]/g,
          "_"
        );
        const sku = skuByFolder.get(game.gameFolder);
        const friendlyName = sku
          ? (lookup.get(normalizeSku(sku))?.data?.title ?? sku)
          : null;

        try {
          await this.backupEmulatorFolder(
            token,
            maxBackups,
            "ps2-folder",
            identifier,
            game.fullPath,
            friendlyName
          );
        } catch (err) {
          const runningHint = (await this.isEmulatorRunning("ps2"))
            ? " (PCSX2 is currently running — likely just a briefly busy file, will retry next cycle)"
            : "";
          logger.warn(
            `[YandexDisk] Failed to back up PS2 folder card game ${identifier}${runningHint}`,
            err
          );
        } finally {
          onItemDone?.();
        }
      }
    } catch (err) {
      logger.warn("[YandexDisk] backupPs2FolderCards failed", err);
    }
  }

  /** Backs up every installed PS3 (RPCS3) title's savedata folder,
   * resolved from RPCS3's own games.yml — no shared-container problem
   * here, each title already has its own directory. */
  public static async backupEmulatorPs3Saves(
    onItemDone?: () => void
  ): Promise<void> {
    const prefs = await this.getPrefs();
    if (!prefs?.yandexDiskToken) return;
    const token = prefs.yandexDiskToken;
    const maxBackups = prefs.yandexDiskMaxBackups ?? 3;

    try {
      const config = await getEmulatorConfig("ps3");
      const titleMap = await readGamesYml(config.executablePath);
      const roots = rpcs3ConfigRoots(config.executablePath);

      // Resolve every title ID to a friendly name in one batch request —
      // same lookup PS1/PS2 use above, and the one the ROM-import flow
      // already relies on for PS3 (its titles are treated as regular
      // SKUs there too).
      const titleIds = Array.from(titleMap.keys());
      const lookup =
        titleIds.length > 0
          ? await fetchShopDetailsForSkus(titleIds)
          : new Map();

      for (const [titleId] of titleMap) {
        const friendlyName =
          lookup.get(normalizeSku(titleId))?.data?.title ?? null;

        for (const root of roots) {
          const savedataDir = path.join(
            root,
            "dev_hdd0",
            "home",
            "00000001",
            "savedata"
          );
          if (!fs.existsSync(savedataDir)) continue;

          let entries: string[];
          try {
            entries = fs.readdirSync(savedataDir);
          } catch {
            continue;
          }

          // RPCS3 sometimes suffixes the save folder (e.g.
          // "NPUB31505-SAVEDATA"), so match by prefix, not exact name.
          const match = entries.find((name) =>
            name.toUpperCase().startsWith(titleId.toUpperCase())
          );
          if (!match) continue;

          try {
            await this.backupEmulatorFolder(
              token,
              maxBackups,
              "ps3",
              titleId,
              path.join(savedataDir, match),
              friendlyName
            );
          } catch (err) {
            const runningHint = (await this.isEmulatorRunning("ps3"))
              ? " (RPCS3 is currently running — likely just a briefly busy file, will retry next cycle)"
              : "";
            logger.warn(
              `[YandexDisk] Failed to back up PS3 save for ${titleId}${runningHint}`,
              err
            );
          }
        }

        onItemDone?.();
      }
    } catch (err) {
      logger.warn("[YandexDisk] backupEmulatorPs3Saves failed", err);
    }
  }

  /** Runs both emulator backup passes — safe to call often, each slot has
   * its own in-process lock and retention, same as regular game backups.
   * Used by the manual "Backup emulators" button, which (like backupNow()
   * for regular games) works regardless of the auto-backup toggle. */
  public static async backupAllEmulatorSaves(
    onProgress?: (done: number, total: number) => void
  ): Promise<void> {
    let tick: (() => void) | undefined;

    if (onProgress) {
      let total = 0;

      try {
        const ps1Config = await getEmulatorConfig("ps1");
        const ps1Files = await resolvePs1MemcardFiles(
          ps1Config.executablePath
        );
        const sharedPaths = await this.readDuckstationSharedCardPaths();
        total += ps1Files.filter(
          (f) => !sharedPaths.has(path.normalize(f))
        ).length;
      } catch {
        // Counting failure shouldn't block the actual backup below.
      }

      try {
        const ps2Config = await getEmulatorConfig("ps2");
        total += this.findPs2FolderCardGames(ps2Config.executablePath).length;
      } catch {
        // ignore
      }

      try {
        const ps3Config = await getEmulatorConfig("ps3");
        const titleMap = await readGamesYml(ps3Config.executablePath);
        total += titleMap.size;
      } catch {
        // ignore
      }

      let done = 0;
      tick = () => onProgress(++done, total);
      onProgress(0, total);
    }

    await this.backupEmulatorMemoryCards(tick);
    await this.backupPs2FolderCards(tick);
    await this.backupEmulatorPs3Saves(tick);
  }

  /** Same as backupAllEmulatorSaves(), but for the automatic triggers
   * (game exit / periodic in-game) — respects the "auto-backup on exit"
   * toggle, same as backupOnGameExit() does for regular games. Without
   * this, disabling that toggle would still silently keep backing up
   * emulator saves automatically. */
  public static async backupAllEmulatorSavesOnAutoTrigger(): Promise<void> {
    const prefs = await this.getPrefs();
    if (!prefs?.yandexDiskBackupEnabled) return;
    await this.backupAllEmulatorSaves();
  }

  /** Restores an emulator save from its Yandex Disk path — figures out
   * which system it belongs to (and therefore which restore flow to use)
   * straight from the remote path, since that's all the caller has. */
  public static async restoreEmulatorBackup(remotePath: string): Promise<void> {
    const token = await this.getToken();
    if (!token) throw new Error("Yandex Disk token not configured");

    const prefix = "disk:/HydraBackups/_emulators/";
    const idx = remotePath.indexOf(prefix);
    if (idx === -1) {
      throw new Error("Not a recognized emulator backup path");
    }

    const rel = remotePath.slice(idx + prefix.length);
    const parts = rel.split("/");
    if (parts.length < 2) {
      throw new Error("Malformed emulator backup path");
    }

    const system = parts[0];
    const identifier = parts[1];

    if (
      system === "ps1" ||
      system === "ps2" ||
      system === "ps3" ||
      system === "ps2-folder"
    ) {
      const runningCheckSystem = system === "ps2-folder" ? "ps2" : system;
      if (await this.isEmulatorRunning(runningCheckSystem)) {
        throw new Error("EMULATOR_RUNNING");
      }
    }

    if (system === "ps1" || system === "ps2") {
      await this.restoreEmulatorMemcard(token, remotePath, system, identifier);
    } else if (system === "ps3") {
      await this.restoreEmulatorSavedata(token, remotePath, identifier);
    } else if (system === "ps2-folder") {
      await this.restorePs2FolderCardGame(token, remotePath, identifier);
    } else {
      throw new Error(`Unknown emulator system in backup path: ${system}`);
    }
  }

  /** Restores a PS1/PS2 memory card by downloading it straight over the
   * card file at its currently-detected location — on a fresh machine
   * (no card there yet), it lands in the emulator's default memory-card
   * folder instead, same place a newly-created card would go. */
  private static async restoreEmulatorMemcard(
    token: string,
    remotePath: string,
    system: "ps1" | "ps2",
    identifier: string
  ): Promise<void> {
    const lockKey = `emulator:${system}:${identifier}`;
    if (this.restoresInProgress.has(lockKey)) {
      throw new Error("RESTORE_ALREADY_IN_PROGRESS");
    }
    this.restoresInProgress.add(lockKey);

    try {
      const config = await getEmulatorConfig(system);
      const dirCandidates =
        system === "ps1"
          ? duckstationMemcardDirCandidates(config.executablePath)
          : pcsx2MemcardDirCandidates(config.executablePath);

      const destDir = dirCandidates[0];
      if (!destDir) {
        throw new Error(
          `Could not determine a memory card directory for ${system}`
        );
      }
      fs.mkdirSync(destDir, { recursive: true });

      const destPath = path.join(destDir, identifier);
      await this.downloadFile(token, remotePath, destPath);

      logger.info(
        `[YandexDisk] Restored ${system} memory card to ${destPath}`
      );
    } finally {
      this.restoresInProgress.delete(lockKey);
    }
  }

  /** Restores a PS3 title's savedata folder by extracting the backed-up
   * archive into RPCS3's savedata directory, overwriting whatever's
   * already there for that title (creating it fresh on a new machine
   * where it doesn't exist yet). */
  private static async restoreEmulatorSavedata(
    token: string,
    remotePath: string,
    titleId: string
  ): Promise<void> {
    const lockKey = `emulator:ps3:${titleId}`;
    if (this.restoresInProgress.has(lockKey)) {
      throw new Error("RESTORE_ALREADY_IN_PROGRESS");
    }
    this.restoresInProgress.add(lockKey);

    const archivePath = path.join(
      os.tmpdir(),
      `hydra-restore-ps3-${titleId}-${Date.now()}.tar.gz`
    );

    try {
      const config = await getEmulatorConfig("ps3");
      const roots = rpcs3ConfigRoots(config.executablePath);
      const root = roots[0];
      if (!root) {
        throw new Error("Could not determine the RPCS3 data directory");
      }

      const savedataDir = path.join(
        root,
        "dev_hdd0",
        "home",
        "00000001",
        "savedata"
      );
      fs.mkdirSync(savedataDir, { recursive: true });

      await this.downloadFile(token, remotePath, archivePath);
      await tar.x({ file: archivePath, cwd: savedataDir });

      logger.info(`[YandexDisk] Restored PS3 savedata for ${titleId}`);
    } finally {
      this.restoresInProgress.delete(lockKey);
      this.safeRmSync(archivePath);
    }
  }

  /** Restores one game's save from a PCSX2 Folder Memory Card backup.
   * Doesn't try to reconstruct the exact original card-slot name (the
   * "cardSlot__gameFolder" split is a best-effort heuristic, and slot
   * naming is just organizational — PCSX2 only cares that the game's own
   * folder exists somewhere under a card-slot directory), just puts the
   * game's folder back under *a* slot directory so PCSX2 can see it. */
  private static async restorePs2FolderCardGame(
    token: string,
    remotePath: string,
    identifier: string
  ): Promise<void> {
    const lockKey = `emulator:ps2-folder:${identifier}`;
    if (this.restoresInProgress.has(lockKey)) {
      throw new Error("RESTORE_ALREADY_IN_PROGRESS");
    }
    this.restoresInProgress.add(lockKey);

    const separatorIndex = identifier.lastIndexOf("__");
    const cardSlot =
      separatorIndex >= 0 ? identifier.slice(0, separatorIndex) : "HydraRestore";

    const archivePath = path.join(
      os.tmpdir(),
      `hydra-restore-ps2-folder-${identifier}-${Date.now()}.tar.gz`
    );

    try {
      const config = await getEmulatorConfig("ps2");
      const baseDir = pcsx2MemcardDirCandidates(config.executablePath)[0];
      if (!baseDir) {
        throw new Error("Could not determine a memory card directory for ps2");
      }

      const slotDir = path.join(baseDir, cardSlot);
      fs.mkdirSync(slotDir, { recursive: true });

      await this.downloadFile(token, remotePath, archivePath);
      await tar.x({ file: archivePath, cwd: slotDir });

      logger.info(
        `[YandexDisk] Restored PS2 folder card game into ${slotDir}. If ` +
          `PCSX2 doesn't pick it up automatically, open Settings > Memory ` +
          `Cards in PCSX2 and assign this folder to a port.`
      );
    } finally {
      this.restoresInProgress.delete(lockKey);
      this.safeRmSync(archivePath);
    }
  }

  public static async checkAndRestoreOnStartup(): Promise<void> {
    const prefs = await this.getPrefs();
    if (!prefs?.yandexDiskRestoreOnStartup || !prefs?.yandexDiskToken) return;

    const token = prefs.yandexDiskToken;

    try {
      const allGames: Game[] = await gamesSublevel.values().all();
      const activeGames = allGames.filter((game) => !game.isDeleted);

      // Process games in small concurrent batches instead of one at a
      // time — a strictly sequential loop over a large library noticeably
      // slows down startup, since each game involves a Ludusavi preview
      // plus network round-trips to Yandex Disk.
      const CONCURRENCY = 5;
      for (let i = 0; i < activeGames.length; i += CONCURRENCY) {
        const batch = activeGames.slice(i, i + CONCURRENCY);
        await Promise.allSettled(
          batch.map((game) => this.restoreGameOnStartup(game, token))
        );
      }
    } catch (err) {
      logger.error("[YandexDisk] checkAndRestoreOnStartup error", err);
    }
  }

  private static async restoreGameOnStartup(
    game: Game,
    token: string
  ): Promise<void> {
    const needsSaveCheck = !game.yandexDiskRestoreAttempted;
    const needsAchievementsCheck = !game.yandexDiskAchievementsRestoreAttempted;
    if (!needsSaveCheck && !needsAchievementsCheck) return;

    let shouldMarkSaveAttempted = false;
    let shouldMarkAchievementsAttempted = false;

    try {
      if (needsSaveCheck) {
        // Check local saves via Ludusavi preview
        const preview = await Ludusavi.getBackupPreview(
          game.shop,
          game.objectId,
          game.winePrefixPath
        );

        const hasLocalSaves =
          preview && Object.keys(preview.games ?? {}).length > 0;

        if (!hasLocalSaves) {
          // Only mark this game as "checked" once we actually got far
          // enough to look at the cloud side — if a local save was
          // already present, there's nothing to conclude either way, so
          // a future launch should still be free to check again (e.g. if
          // that local save later goes missing).
          shouldMarkSaveAttempted = true;

          const backups = await this.listBackups(game);
          if (backups.length > 0) {
            logger.info(`[YandexDisk] Restoring saves for ${game.title}`);
            await this.downloadAndRestoreBackup(game, backups[0].path);
          }
        }
      }

      if (needsAchievementsCheck) {
        // Unlike the save check above, this always gets marked done
        // regardless of hasLocalSaves — restoreAchievements() merges
        // rather than overwrites, and swallows its own errors
        // internally, so there's no meaningful outcome here to gate on;
        // checking once per game is enough, not once per startup forever.
        await this.restoreAchievements(game, token);
        shouldMarkAchievementsAttempted = true;
      }
    } catch (e) {
      logger.warn(
        `[YandexDisk] checkAndRestore failed for ${game.objectId}`,
        e
      );
    } finally {
      // Mark as attempted regardless of success/failure of the restore
      // itself, so this only runs once per game per "backup epoch"
      // instead of retrying forever when there's legitimately nothing
      // to restore. performBackup() clears yandexDiskRestoreAttempted
      // again whenever a fresh backup is made, so a future save-restore
      // attempt stays possible (the achievements flag isn't reset the
      // same way — see the field's own comment in level.types.ts).
      if (shouldMarkSaveAttempted || shouldMarkAchievementsAttempted) {
        const gameKey = levelKeys.game(game.shop, game.objectId);
        const current = await gamesSublevel.get(gameKey).catch(() => null);
        if (current) {
          await gamesSublevel.put(gameKey, {
            ...current,
            ...(shouldMarkSaveAttempted
              ? { yandexDiskRestoreAttempted: true }
              : {}),
            ...(shouldMarkAchievementsAttempted
              ? { yandexDiskAchievementsRestoreAttempted: true }
              : {}),
          });
        }
      }
    }
  }

  public static async backupAchievements(game: Game): Promise<void> {
    const prefs = await this.getPrefs();
    const token = prefs?.yandexDiskToken;
    if (!token) return;

    const tmpPath = path.join(
      os.tmpdir(),
      `hydra-ach-${game.objectId}-${Date.now()}.json`
    );

    try {
      const gameKey = levelKeys.game(game.shop, game.objectId);
      const gameAchData = await gameAchievementsSublevel
        .get(gameKey)
        .catch(() => null);
      const achievements: UnlockedAchievement[] =
        gameAchData?.unlockedAchievements ?? [];
      if (!achievements || achievements.length === 0) return;

      const remoteDir = this.getRemoteGameDir(game);
      await this.ensureRemoteDir(token, remoteDir);

      fs.writeFileSync(tmpPath, JSON.stringify(achievements, null, 2));

      await this.uploadFile(token, tmpPath, `${remoteDir}/achievements.json`);

      logger.info(`[YandexDisk] Achievements backed up for ${game.title}`);
    } catch (err) {
      logger.error("[YandexDisk] backupAchievements error", err);
    } finally {
      this.safeRmSync(tmpPath);
    }
  }

  public static async restoreAchievements(
    game: Game,
    token: string
  ): Promise<void> {
    const remoteDir = this.getRemoteGameDir(game);
    const remotePath = `${remoteDir}/achievements.json`;
    const tmpPath = path.join(
      os.tmpdir(),
      `hydra-ach-restore-${game.objectId}-${Date.now()}.json`
    );

    try {
      try {
        await this.downloadFile(token, remotePath, tmpPath);
      } catch (e: any) {
        // 404 = no remote achievements, skip silently
        if (e?.response?.status === 404) return;
        throw e;
      }

      const achievements: UnlockedAchievement[] = JSON.parse(
        fs.readFileSync(tmpPath, "utf-8")
      );

      if (!achievements || achievements.length === 0) return;

      const winePrefix = game.winePrefixPath;

      // Merge the backed-up achievements into whatever's on disk instead of
      // skipping outright when the file already exists — emulators create
      // this file the moment the game first runs, so "already exists" is
      // the common case, not the exception, and skipping meant a restore
      // almost never actually applied anything.
      const goldbergDir = this.findAchievementDir(game, "goldberg", winePrefix);
      if (goldbergDir) {
        this.mergeGoldbergStyleAchievements(
          path.join(goldbergDir, "achievements.json"),
          achievements
        );
      }

      const codexDir = this.findAchievementDir(game, "codex", winePrefix);
      if (codexDir) {
        this.mergeCodexAchievements(
          path.join(codexDir, "achievements.ini"),
          achievements
        );
      }

      const empressDir = this.findAchievementDir(game, "empress", winePrefix);
      if (empressDir) {
        this.mergeGoldbergStyleAchievements(
          path.join(empressDir, "achievements.json"),
          achievements
        );
      }

      // Update persisted achievement store
      const gameKey = levelKeys.game(game.shop, game.objectId);
      const existing = await gameAchievementsSublevel
        .get(gameKey)
        .catch(() => null);
      if (existing) {
        await gameAchievementsSublevel.put(gameKey, {
          ...existing,
          unlockedAchievements: achievements,
        });
      }

      logger.info(`[YandexDisk] Achievements restored for ${game.title}`);
    } catch (err) {
      logger.warn("[YandexDisk] restoreAchievements error", err);
    } finally {
      this.safeRmSync(tmpPath);
    }
  }

  /** Merges backed-up achievements into a Goldberg/EMPRESS-style JSON file
   * (`{ name: { earned, earned_time } }`), keeping any existing entries as
   * they are and only adding ones missing locally. Never removes or
   * downgrades anything already unlocked on disk. */
  private static mergeGoldbergStyleAchievements(
    filePath: string,
    achievements: UnlockedAchievement[]
  ): void {
    let existingData: Record<string, { earned: number; earned_time: number }> =
      {};

    if (fs.existsSync(filePath)) {
      try {
        existingData = JSON.parse(fs.readFileSync(filePath, "utf-8"));
      } catch (err) {
        logger.warn(
          `[YandexDisk] Failed to parse existing achievements file ${filePath}, treating as empty`,
          err
        );
        existingData = {};
      }
    }

    const merged = { ...existingData };
    for (const ach of achievements) {
      if (!merged[ach.name]) {
        merged[ach.name] = {
          earned: 1,
          earned_time: ach.unlockTime
            ? Math.floor(new Date(ach.unlockTime).getTime() / 1000)
            : Math.floor(Date.now() / 1000),
        };
      }
    }

    fs.writeFileSync(filePath, JSON.stringify(merged, null, 2));
  }

  /** Merges backed-up achievements into a CODEX-style achievements.ini
   * (`[STATE]` + one `NAME=1` line per unlocked achievement), keeping any
   * names already present and adding missing ones. */
  private static mergeCodexAchievements(
    filePath: string,
    achievements: UnlockedAchievement[]
  ): void {
    const names = new Set<string>();

    if (fs.existsSync(filePath)) {
      const existingContent = fs.readFileSync(filePath, "utf-8");
      for (const line of existingContent.split("\n")) {
        const name = line.split("=")[0]?.trim();
        if (name && name !== "[STATE]") names.add(name);
      }
    }

    for (const ach of achievements) {
      names.add(ach.name);
    }

    let iniContent = "[STATE]\n";
    for (const name of names) {
      iniContent += `${name}=1\n`;
    }

    fs.writeFileSync(filePath, iniContent);
  }

  private static findAchievementDir(
    game: Game,
    emulator: "goldberg" | "codex" | "empress",
    winePrefix?: string | null
  ): string | null {
    try {
      const appDataPath = SystemPath.getPath("appData");
      const candidates: string[] = [];

      if (process.platform === "win32") {
        // Windows paths
        const localAppData =
          process.env.LOCALAPPDATA ?? path.join(appDataPath, "..", "Local");
        candidates.push(
          path.join(localAppData, "CODEX", game.objectId),
          path.join(localAppData, "Goldberg SteamEmu", game.objectId),
          path.join(localAppData, "EMPRESS", game.objectId)
        );
      } else if (winePrefix) {
        // Wine prefix paths
        const wineLocal = path.join(
          winePrefix,
          "drive_c",
          "users",
          "steamuser",
          "Local Settings",
          "Application Data"
        );
        candidates.push(
          path.join(wineLocal, "CODEX", game.objectId),
          path.join(wineLocal, "Goldberg SteamEmu", game.objectId),
          path.join(wineLocal, "EMPRESS", game.objectId)
        );
      }

      for (const candidate of candidates) {
        const name = candidate.toLowerCase();
        if (
          (emulator === "goldberg" && name.includes("goldberg")) ||
          (emulator === "codex" && name.includes("codex")) ||
          (emulator === "empress" && name.includes("empress"))
        ) {
          if (fs.existsSync(candidate)) {
            return candidate;
          }
        }
      }
    } catch {
      // ignore
    }
    return null;
  }

  /* -----------------------------------------------------------------
   * The methods below are additive helpers used by CloudStorageService
   * (the "Облачное сохранение" settings section). They reuse the same
   * token/HTTP plumbing as the rest of this class but never touch the
   * automatic backup/restore/achievements flows above.
   * --------------------------------------------------------------- */

  public static async getToken(): Promise<string | null> {
    const prefs = await this.getPrefs();
    return prefs?.yandexDiskToken ?? null;
  }

  /** Checks whether the currently stored token still works, without
   * requiring the user to type anything in. Returns null when there's no
   * token at all (not connected — different from "connected but the
   * token stopped working"). Unlike validateToken() (used for the
   * interactive "check token" button, where any failure is fine to show
   * as invalid — the user can just retry), this distinguishes a genuine
   * auth rejection from a transient network issue: a background check
   * that runs unattended every few hours shouldn't scare the user with
   * a "reconnect" warning just because the network blipped once. */
  public static async checkTokenHealth(): Promise<boolean | null> {
    const token = await this.getToken();
    if (!token) return null;

    try {
      await this.withRetry(() =>
        axios.get(YANDEX_DISK_API, {
          headers: { Authorization: `OAuth ${token}` },
          timeout: REQUEST_TIMEOUT_SHORT_MS,
        })
      );
      return true;
    } catch (err: any) {
      const status = err?.response?.status;
      // Only a definitive auth rejection means the token itself is bad.
      // Anything else (network blip, timeout, DNS hiccup, ...) is
      // inconclusive, so don't report it as an invalid token.
      if (status === 401 || status === 403) return false;
      return true;
    }
  }

  public static async getAccountInfo(): Promise<{
    login: string | null;
    displayName: string | null;
  } | null> {
    const token = await this.getToken();
    if (!token) return null;

    try {
      const { data } = await axios.get(YANDEX_DISK_API, {
        params: { fields: "user" },
        headers: { Authorization: `OAuth ${token}` },
        timeout: REQUEST_TIMEOUT_SHORT_MS,
      });

      return {
        login: data?.user?.login ?? null,
        displayName: data?.user?.display_name ?? null,
      };
    } catch {
      return null;
    }
  }

  private static async downloadTextFile(
    token: string,
    remotePath: string
  ): Promise<string> {
    const downloadUrl = await this.getResourceDownloadUrl(remotePath, token);
    const response = await axios.get(downloadUrl, {
      responseType: "text",
      timeout: REQUEST_TIMEOUT_DEFAULT_MS,
    });
    return typeof response.data === "string"
      ? response.data
      : JSON.stringify(response.data);
  }

  public static async getResourceDownloadUrl(
    remotePath: string,
    tokenOverride?: string
  ): Promise<string> {
    const token = tokenOverride ?? (await this.getToken());
    if (!token) throw new Error("Yandex Disk token not configured");

    const { data } = await this.withRetry(() =>
      axios.get(`${YANDEX_DISK_API}/resources/download`, {
        params: { path: remotePath },
        headers: { Authorization: `OAuth ${token}` },
        timeout: REQUEST_TIMEOUT_DEFAULT_MS,
      })
    );

    return data.href;
  }

  public static async downloadBackupToFile(
    remotePath: string,
    destPath: string,
    onProgress?: (percent: number) => void
  ): Promise<void> {
    const token = await this.getToken();
    if (!token) throw new Error("Yandex Disk token not configured");

    // Fresh download URL on every retry attempt, same reasoning as
    // downloadFile/uploadFile above.
    await this.withRetry(
      () =>
        new Promise<void>((resolve, reject) => {
          this.getResourceDownloadUrl(remotePath, token)
            .then((downloadUrl) =>
              axios.get(downloadUrl, {
                responseType: "stream",
                timeout: REQUEST_TIMEOUT_TRANSFER_MS,
                onDownloadProgress: (progressEvent) => {
                  if (onProgress && progressEvent.total) {
                    onProgress(
                      Math.round(
                        (progressEvent.loaded / progressEvent.total) * 100
                      )
                    );
                  }
                },
              })
            )
            .then((response) => {
              const writer = fs.createWriteStream(destPath);
              response.data.pipe(writer);
              writer.on("finish", () => resolve());
              writer.on("error", reject);
              response.data.on("error", reject);
            })
            .catch(reject);
        })
    );
  }

  public static async deleteBackupFile(remotePath: string): Promise<void> {
    const token = await this.getToken();
    if (!token) throw new Error("Yandex Disk token not configured");

    try {
      await this.withRetry(() =>
        axios.delete(`${YANDEX_DISK_API}/resources`, {
          params: { path: remotePath, permanently: true },
          headers: { Authorization: `OAuth ${token}` },
          timeout: REQUEST_TIMEOUT_DEFAULT_MS,
        })
      );
    } catch (err: any) {
      // Already gone (e.g. deleted by a concurrent retention prune, or a
      // duplicate click) — the desired end state is achieved either way,
      // so this isn't a real failure.
      if (err?.response?.status !== 404) throw err;
    }

    // Best-effort: the metadata sidecar may or may not exist.
    try {
      await this.withRetry(() =>
        axios.delete(`${YANDEX_DISK_API}/resources`, {
          params: { path: `${remotePath}.metadata.json`, permanently: true },
          headers: { Authorization: `OAuth ${token}` },
          timeout: REQUEST_TIMEOUT_DEFAULT_MS,
        })
      );
    } catch {
      // ignore — sidecar may not exist (legacy backup)
    }
  }

  /**
   * Lists every backup archive under disk:/HydraBackups across all games,
   * for the unified cloud storage manager. Uses Yandex's flat file listing
   * endpoint (a single paginated call) rather than walking each game
   * folder individually.
   */
  public static async listAllBackups(): Promise<CloudStorageBackupEntry[]> {
    const token = await this.getToken();
    if (!token) return [];

    const rootPrefix = "disk:/HydraBackups/";

    try {
      const limit = LIST_BACKUPS_PAGE_SIZE;
      let offset = 0;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rawItems: any[] = [];

      for (;;) {
        const { data } = await this.withRetry(() =>
          axios.get(`${YANDEX_DISK_API}/resources/files`, {
            params: {
              limit,
              offset,
              sort: "-modified",
              // Explicitly request custom_properties — that's where new
              // backups store their metadata (see performBackup), returned
              // for free in this same listing call, no extra request per
              // item needed.
              fields:
                "items.path,items.name,items.created,items.modified," +
                "items.size,items.type,items.custom_properties",
            },
            headers: { Authorization: `OAuth ${token}` },
            timeout: REQUEST_TIMEOUT_DEFAULT_MS,
          })
        );

        const items = data.items ?? [];
        rawItems.push(...items);

        if (items.length < limit || offset >= LIST_BACKUPS_MAX_OFFSET) break;
        offset += limit;
      }

      const relevant = rawItems.filter(
        (item) =>
          typeof item.path === "string" && item.path.startsWith(rootPrefix)
      );

      // Emulator saves live under their own _emulators/ subtree and are
      // parsed separately below (emulatorEntries) — PS3 and PS2-folder
      // backups are .tar.gz too, so without this exclusion they'd match
      // here AND there, showing up twice with a bogus shop ("_emulators")
      // on the first copy.
      const archives = relevant.filter(
        (item) =>
          item.name.endsWith(".tar.gz") &&
          !item.path.slice(rootPrefix.length).startsWith("_emulators/")
      );

      // Legacy fallback only: older backups (made before this fix) store
      // metadata in a sidecar `<archive>.tar.gz.metadata.json` file instead
      // of custom_properties, and reading those still needs a download per
      // item. New backups never need this map at all.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sidecarByArchivePath = new Map<string, any>();
      for (const item of relevant) {
        if (item.name.endsWith(".tar.gz.metadata.json")) {
          sidecarByArchivePath.set(
            item.path.replace(/\.metadata\.json$/, ""),
            item
          );
        }
      }

      const allGames = await gamesSublevel.values().all();
      const gameTitleByKey = new Map<string, string>();
      for (const game of allGames) {
        gameTitleByKey.set(`${game.shop}:${game.objectId}`, game.title);
      }

      const parseCustomProperties = (
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        props: any
      ): CloudStorageBackupEntry["metadata"] => {
        if (!props || !props.gameName) return null;
        return {
          gameName: props.gameName,
          steamAppId: props.steamAppId,
          gameVersion: props.gameVersion || null,
          platform: props.platform,
          backupDate: props.backupDate,
          hostname: props.hostname || null,
        };
      };

      // Build entries in parallel — the only per-item network cost left is
      // the legacy sidecar fallback, and even that now happens concurrently
      // instead of one-by-one.
      const entries = await Promise.all(
        archives.map(async (archive) => {
          const relativePath = archive.path.slice(rootPrefix.length);
          const parts = relativePath.split("/");
          if (parts.length < 2) return null;

          const shop = parts[0] as GameShop;
          const objectId = parts[1];

          // Fast path: metadata already came back with this listing call.
          let metadata = parseCustomProperties(archive.custom_properties);

          // Slow path, legacy backups only: no custom_properties means
          // this backup predates the fix, fall back to its sidecar file.
          if (!metadata) {
            const sidecarItem = sidecarByArchivePath.get(archive.path);
            if (sidecarItem) {
              try {
                const content = await this.downloadTextFile(
                  token,
                  sidecarItem.path
                );
                const parsed = JSON.parse(content);
                metadata = {
                  gameName: parsed.gameName,
                  steamAppId: parsed.steamAppId,
                  gameVersion: parsed.gameVersion ?? null,
                  platform: parsed.platform,
                  backupDate: parsed.backupDate,
                  hostname: parsed.hostname ?? null,
                };
              } catch (err) {
                logger.warn(
                  "[YandexDisk] Failed to read metadata sidecar",
                  err
                );
              }
            }
          }

          return {
            path: archive.path,
            name: archive.name,
            shop,
            objectId,
            gameTitle:
              gameTitleByKey.get(`${shop}:${objectId}`) ??
              metadata?.gameName ??
              objectId,
            created: archive.created,
            modified: archive.modified,
            size: archive.size ?? 0,
            metadata,
          } satisfies CloudStorageBackupEntry;
        })
      );

      // Emulator saves (PS1/PS2/PS3) live under a differently-shaped path
      // (_emulators/{system}/{identifier}/...) than regular game backups
      // (shop/objectId/...), and PS1/PS2 cards aren't .tar.gz archives at
      // all — so they need their own pass here rather than being forced
      // through the game-oriented parsing above.
      const emulatorEntries = relevant
        .filter((item) => {
          const rel = item.path.slice(rootPrefix.length);
          return item.type === "file" && rel.startsWith("_emulators/");
        })
        .map((item) => {
          const rel = item.path.slice(rootPrefix.length);
          const parts = rel.split("/");
          if (parts.length < 3) return null;

          const system = parts[1]; // "ps1" | "ps2" | "ps3" | "ps2-folder"
          const identifier = parts[2]; // card file name, PS3 title ID, or "cardSlot__gameFolder"
          const systemLabel =
            system === "ps1"
              ? "PS1"
              : system === "ps2"
                ? "PS2"
                : system === "ps2-folder"
                  ? "PS2 (папка)"
                  : "PS3";

          // For PS1/PS2 specifically, the card can hold several games —
          // the "contains" property (set at backup time from reading the
          // card's own directory) lists which ones, so the manager can
          // show more than just the opaque card file name. For PCSX2
          // Folder Memory Card games, show the cleaner game-folder part
          // of the identifier (after the last "__") rather than the raw
          // "cardSlot__gameFolder" string, since that's what the friendly
          // name (in "contains") is describing.
          const displayIdentifier =
            system === "ps2-folder"
              ? (identifier.split("__").pop() ?? identifier)
              : identifier;

          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const contains = (item as any).custom_properties?.contains;
          const gameTitle = contains
            ? `${contains} — ${systemLabel}: ${displayIdentifier}`
            : `${systemLabel}: ${displayIdentifier}`;

          return {
            path: item.path,
            name: item.name,
            // Not a real library game — restore for these is routed
            // separately by the renderer via emulatorSystem below,
            // rather than the regular game-restore flow.
            shop: "custom" as GameShop,
            objectId: identifier,
            gameTitle,
            created: item.created,
            modified: item.modified,
            size: item.size ?? 0,
            metadata: null,
            emulatorSystem: system as "ps1" | "ps2" | "ps3" | "ps2-folder",
          } satisfies CloudStorageBackupEntry;
        })
        .filter((entry): entry is CloudStorageBackupEntry => entry !== null);

      return entries
        .filter((entry): entry is CloudStorageBackupEntry => entry !== null)
        .concat(emulatorEntries)
        .sort((a, b) => b.modified.localeCompare(a.modified));
    } catch (err) {
      logger.error("[YandexDisk] listAllBackups error", err);
      return [];
    }
  }

  public static async getStorageUsage(
    backups?: CloudStorageBackupEntry[]
  ): Promise<CloudStorageUsage> {
    const token = await this.getToken();
    if (!token) {
      return { totalSpace: 0, usedSpace: 0, backupsSize: 0, backupsCount: 0 };
    }

    const [diskInfo, resolvedBackups] = await Promise.all([
      axios
        .get(YANDEX_DISK_API, {
          headers: { Authorization: `OAuth ${token}` },
          timeout: REQUEST_TIMEOUT_SHORT_MS,
        })
        .then((response) => response.data)
        .catch(() => null),
      backups ? Promise.resolve(backups) : this.listAllBackups(),
    ]);

    const backupsSize = resolvedBackups.reduce(
      (sum, entry) => sum + (entry.size ?? 0),
      0
    );

    return {
      totalSpace: diskInfo?.total_space ?? 0,
      usedSpace: diskInfo?.used_space ?? 0,
      backupsSize,
      backupsCount: resolvedBackups.length,
    };
  }
}
