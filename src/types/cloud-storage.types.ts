import type { GameShop } from "./game.types";

export interface CloudBackupMetadataSummary {
  gameName: string;
  steamAppId: string;
  gameVersion: string | null;
  platform: NodeJS.Platform | string;
  backupDate: string;
  /** Name of the computer the backup was made on — helps tell backups
   * apart when the same Yandex Disk account is used from multiple PCs. */
  hostname: string | null;
}

export interface CloudBackupEntry {
  /** Full remote path of the archive, e.g. disk:/HydraBackups/steam/220/backup_....tar.gz */
  path: string;
  /** File name of the archive */
  name: string;
  shop: GameShop;
  objectId: string;
  /** Resolved from the local library when available, falling back to metadata or objectId */
  gameTitle: string;
  created: string;
  modified: string;
  size: number;
  /** Present only when a metadata sidecar file was uploaded alongside the archive */
  metadata: CloudBackupMetadataSummary | null;
  /** Set only for PS1/PS2/PS3 emulator saves — these aren't tied to a
   * library Game record, so the UI needs to route "Restore" to a
   * different flow instead of trying to look one up. */
  emulatorSystem?: "ps1" | "ps2" | "ps3" | "ps2-folder";
}

export interface CloudStorageUsage {
  totalSpace: number;
  usedSpace: number;
  backupsSize: number;
  backupsCount: number;
}
