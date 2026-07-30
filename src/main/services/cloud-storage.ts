import path from "node:path";
import fs from "node:fs";
import type { CloudBackupEntry, CloudStorageUsage } from "@types";
import { YandexDiskBackup } from "./yandex-disk-backup";
import { logger } from "./logger";

/**
 * Facade used by the "Облачное сохранение" settings section.
 *
 * This service is intentionally thin: it does not talk to the Yandex
 * Disk API directly. All HTTP/token/auth plumbing continues to live in
 * YandexDiskBackup, which already owns the automatic backup/restore
 * flows and must not be duplicated or reimplemented here.
 */
export class CloudStorageService {
  /**
   * Returns the backup list and storage usage together, computed from a
   * single listAllBackups() scan. Prefer this over calling listBackups()
   * and getStorageUsage() separately — that would scan the whole
   * disk:/HydraBackups tree twice for the same page load.
   */
  public static async getManagerData(): Promise<{
    backups: CloudBackupEntry[];
    usage: CloudStorageUsage;
  }> {
    const backups = await YandexDiskBackup.listAllBackups();
    const usage = await YandexDiskBackup.getStorageUsage(backups);
    return { backups, usage };
  }

  public static async getDownloadUrl(remotePath: string): Promise<string> {
    return YandexDiskBackup.getResourceDownloadUrl(remotePath);
  }

  /** Backs up every game in the library right now. See
   * YandexDiskBackup.backupAllGames() for details. */
  public static async backupAllGames(
    onProgress?: (done: number, total: number) => void
  ): Promise<{ total: number; succeeded: number; failed: number }> {
    return YandexDiskBackup.backupAllGames(onProgress);
  }

  /** Backs up detected PS1/PS2 memory cards and PS3 savedata folders. See
   * YandexDiskBackup.backupAllEmulatorSaves() for details. */
  public static async backupEmulatorSaves(
    onProgress?: (done: number, total: number) => void
  ): Promise<void> {
    return YandexDiskBackup.backupAllEmulatorSaves(onProgress);
  }

  /** Restores a PS1/PS2/PS3 emulator save. See
   * YandexDiskBackup.restoreEmulatorBackup() for details. */
  public static async restoreEmulatorBackup(remotePath: string): Promise<void> {
    return YandexDiskBackup.restoreEmulatorBackup(remotePath);
  }

  /**
   * Downloads a backup archive into a user-chosen folder, reporting
   * progress via onProgress (0-100). Returns the local file path.
   */
  public static async downloadBackup(
    remotePath: string,
    destDir: string,
    onProgress?: (percent: number) => void
  ): Promise<string> {
    const fileName = remotePath.split("/").pop() ?? "backup.tar.gz";
    const destPath = path.join(destDir, fileName);

    await YandexDiskBackup.downloadBackupToFile(remotePath, destPath, onProgress);

    return destPath;
  }

  public static async deleteBackup(remotePath: string): Promise<void> {
    await YandexDiskBackup.deleteBackupFile(remotePath);
  }

  public static async ensureDownloadDirExists(destDir: string): Promise<void> {
    try {
      fs.mkdirSync(destDir, { recursive: true });
    } catch (err) {
      logger.error("[CloudStorage] Failed to ensure download directory", err);
      throw err;
    }
  }
}
