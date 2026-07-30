// Auto-update is intentionally disabled in this fork. The upstream logic
// here checked hydralauncher/hydra's own releases via electron-updater —
// if version numbers ever matched, that could pull down and install the
// official team's build over this fork, silently overwriting the Yandex
// Disk feature. If you set up your own publish target in
// electron-builder.yml (your own GitHub repo) and want update-checking
// back, restore this file from the original Hydra source and point it at
// your own release feed instead.
export class UpdateManager {
  public static async checkForUpdates(): Promise<boolean> {
    return false;
  }
}
