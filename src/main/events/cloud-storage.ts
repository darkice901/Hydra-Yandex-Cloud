import { registerEvent } from "./register-event";
import { CloudStorageService, WindowManager, logger } from "@main/services";

// Note: restoring a cloud backup reuses the existing "restoreYandexDiskBackup"
// channel (see ./yandex-disk.ts) — it already resolves the game from the
// local library and calls YandexDiskBackup.downloadAndRestoreBackup, so
// there is no need for a separate handler here.

const getCloudManagerData = async (_event: Electron.IpcMainInvokeEvent) => {
  return CloudStorageService.getManagerData();
};

const downloadCloudBackup = async (
  _event: Electron.IpcMainInvokeEvent,
  remotePath: string,
  destDir: string
) => {
  try {
    await CloudStorageService.ensureDownloadDirExists(destDir);

    const localPath = await CloudStorageService.downloadBackup(
      remotePath,
      destDir,
      (percent) => {
        WindowManager.sendToAppWindows("on-cloud-backup-download-progress", {
          path: remotePath,
          percent,
        });
      }
    );

    WindowManager.sendToAppWindows("on-cloud-backup-download-complete", {
      path: remotePath,
      success: true,
      localPath,
    });

    return { success: true, localPath };
  } catch (err) {
    logger.error("[CloudStorage] downloadCloudBackup error", err);

    WindowManager.sendToAppWindows("on-cloud-backup-download-complete", {
      path: remotePath,
      success: false,
    });

    throw err;
  }
};

const deleteCloudBackup = async (
  _event: Electron.IpcMainInvokeEvent,
  remotePath: string
) => {
  await CloudStorageService.deleteBackup(remotePath);
  return { success: true };
};

const backupAllGames = async (_event: Electron.IpcMainInvokeEvent) => {
  try {
    const result = await CloudStorageService.backupAllGames((done, total) => {
      WindowManager.sendToAppWindows("on-cloud-backup-all-progress", {
        done,
        total,
      });
    });

    WindowManager.sendToAppWindows("on-cloud-backup-all-complete", {
      success: true,
      ...result,
    });

    return result;
  } catch (err) {
    logger.error("[CloudStorage] backupAllGames error", err);

    WindowManager.sendToAppWindows("on-cloud-backup-all-complete", {
      success: false,
    });

    throw err;
  }
};

const backupEmulatorSaves = async (_event: Electron.IpcMainInvokeEvent) => {
  try {
    await CloudStorageService.backupEmulatorSaves((done, total) => {
      WindowManager.sendToAppWindows("on-emulator-backup-progress", {
        done,
        total,
      });
    });
    WindowManager.sendToAppWindows("on-emulator-backup-complete", {
      success: true,
    });
    return { success: true };
  } catch (err) {
    logger.error("[CloudStorage] backupEmulatorSaves error", err);
    WindowManager.sendToAppWindows("on-emulator-backup-complete", {
      success: false,
    });
    throw err;
  }
};

const restoreEmulatorBackup = async (
  _event: Electron.IpcMainInvokeEvent,
  remotePath: string
) => {
  try {
    await CloudStorageService.restoreEmulatorBackup(remotePath);
    return { success: true };
  } catch (err) {
    logger.error("[CloudStorage] restoreEmulatorBackup error", err);
    throw err;
  }
};

registerEvent("getCloudManagerData", getCloudManagerData);
registerEvent("downloadCloudBackup", downloadCloudBackup);
registerEvent("deleteCloudBackup", deleteCloudBackup);
registerEvent("backupAllGames", backupAllGames);
registerEvent("backupEmulatorSaves", backupEmulatorSaves);
registerEvent("restoreEmulatorBackup", restoreEmulatorBackup);
