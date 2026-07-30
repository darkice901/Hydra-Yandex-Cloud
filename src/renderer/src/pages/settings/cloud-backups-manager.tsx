import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertIcon,
  DownloadIcon,
  HistoryIcon,
  KebabHorizontalIcon,
  SearchIcon,
  SyncIcon,
  TrashIcon,
  UploadIcon,
} from "@primer/octicons-react";
import { formatBytes } from "@shared";
import {
  Button,
  ConfirmationModal,
  ProgressBar,
  SelectField,
  TextField,
} from "@renderer/components";
import { DropdownMenu } from "@renderer/components/dropdown-menu/dropdown-menu";
import { useToast } from "@renderer/hooks";
import type { CloudBackupEntry, CloudStorageUsage } from "@types";
import "./cloud-backups-manager.scss";

type SortKey = "date" | "name" | "size";

// Estimated row height (px) — includes item padding/border and the gap to
// the next item. Only used to size the virtualizer before it measures real
// rows; doesn't need to be pixel-perfect.
const BACKUP_ITEM_HEIGHT = 64;

// Show a low-space warning once the account's Yandex Disk usage crosses
// this percentage — not specific to backups, this is the whole disk quota.
const LOW_SPACE_WARNING_THRESHOLD_PERCENT = 90;

const formatDate = (iso: string | null | undefined): string => {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
};

interface Props {
  /** Whether the Yandex Disk account is currently connected. */
  connected: boolean;
}

export function CloudBackupsManager({ connected }: Readonly<Props>) {
  const { t } = useTranslation("settings");
  const { showSuccessToast, showErrorToast } = useToast();

  const [backups, setBackups] = useState<CloudBackupEntry[]>([]);
  const [usage, setUsage] = useState<CloudStorageUsage | null>(null);
  const [loadState, setLoadState] = useState<
    "idle" | "loading" | "error" | "loaded"
  >("idle");
  const [refreshing, setRefreshing] = useState(false);

  const [search, setSearch] = useState("");
  const [sortKey, setSortKey] = useState<SortKey>("date");

  const [downloadingPath, setDownloadingPath] = useState<string | null>(null);
  const [downloadProgress, setDownloadProgress] = useState(0);
  const [restoringPath, setRestoringPath] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<CloudBackupEntry | null>(
    null
  );
  const [isDeleting, setIsDeleting] = useState(false);

  const [isBackingUpAll, setIsBackingUpAll] = useState(false);
  const [isBackingUpEmulators, setIsBackingUpEmulators] = useState(false);
  const [bulkProgress, setBulkProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [emulatorProgress, setEmulatorProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);

  const load = useCallback(async () => {
    if (!connected) {
      setBackups([]);
      setUsage(null);
      setLoadState("idle");
      return;
    }

    setLoadState((prev) => (prev === "loaded" ? prev : "loading"));
    setRefreshing(true);

    try {
      const { backups: backupsResult, usage: usageResult } =
        await window.electron.getCloudManagerData();

      setBackups(backupsResult);
      setUsage(usageResult);
      setLoadState("loaded");
    } catch {
      setLoadState("error");
    } finally {
      setRefreshing(false);
    }
  }, [connected]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    const removeProgressListener = window.electron.onCloudBackupDownloadProgress(
      ({ path, percent }) => {
        setDownloadingPath(path);
        setDownloadProgress(percent);
      }
    );

    const removeCompleteListener = window.electron.onCloudBackupDownloadComplete(
      ({ success, localPath }) => {
        setDownloadingPath(null);
        setDownloadProgress(0);

        if (success) {
          showSuccessToast(
            t("cloud_storage_download_complete", "Загрузка завершена"),
            localPath
          );
        } else {
          showErrorToast(
            t("cloud_storage_download_error", "Ошибка загрузки")
          );
        }
      }
    );

    return () => {
      removeProgressListener();
      removeCompleteListener();
    };
  }, [showSuccessToast, showErrorToast, t]);

  useEffect(() => {
    const removeBulkProgressListener = window.electron.onCloudBackupAllProgress(
      ({ done, total }) => {
        setBulkProgress({ done, total });
      }
    );

    const removeBulkCompleteListener = window.electron.onCloudBackupAllComplete(
      ({ success, total, succeeded, failed }) => {
        setIsBackingUpAll(false);
        setBulkProgress(null);

        if (success) {
          showSuccessToast(
            t("cloud_storage_backup_all_success", {
              succeeded,
              total,
              defaultValue: "Бэкап завершён: {{succeeded}} из {{total}}",
            })
          );
          if (failed) {
            showErrorToast(
              t("cloud_storage_backup_all_partial", {
                failed,
                defaultValue: "Не удалось забэкапить: {{failed}}",
              })
            );
          }
          load();
        } else {
          showErrorToast(
            t("cloud_storage_backup_all_error", "Ошибка массового бэкапа")
          );
        }
      }
    );

    return () => {
      removeBulkProgressListener();
      removeBulkCompleteListener();
    };
  }, [showSuccessToast, showErrorToast, t, load]);

  useEffect(() => {
    const removeProgressListener = window.electron.onEmulatorBackupProgress(
      ({ done, total }) => {
        setEmulatorProgress({ done, total });
      }
    );

    const removeCompleteListener = window.electron.onEmulatorBackupComplete(
      ({ success }) => {
        setIsBackingUpEmulators(false);
        setEmulatorProgress(null);

        if (success) {
          showSuccessToast(
            t(
              "cloud_storage_backup_emulators_success",
              "Сохранения эмуляторов забэкаплены"
            )
          );
          load();
        } else {
          showErrorToast(
            t(
              "cloud_storage_backup_emulators_error",
              "Ошибка бэкапа сохранений эмуляторов"
            )
          );
        }
      }
    );

    return () => {
      removeProgressListener();
      removeCompleteListener();
    };
  }, [showSuccessToast, showErrorToast, t, load]);

  const handleBackupAll = async () => {
    setIsBackingUpAll(true);
    setBulkProgress({ done: 0, total: 0 });
    try {
      await window.electron.backupAllGames();
    } catch {
      // No showErrorToast here — the main process always sends
      // on-cloud-backup-all-complete with success:false before
      // re-throwing, so the listener below already shows it. This catch
      // only resets local UI state as a defensive fallback in case that
      // event somehow doesn't arrive.
      setIsBackingUpAll(false);
      setBulkProgress(null);
    }
  };

  const handleBackupEmulatorSaves = async () => {
    setIsBackingUpEmulators(true);
    setEmulatorProgress({ done: 0, total: 0 });
    try {
      await window.electron.backupEmulatorSaves();
    } catch {
      // No showErrorToast here — same reasoning as handleBackupAll above:
      // the main process always sends on-emulator-backup-complete with
      // success:false before re-throwing, so the listener already shows
      // it. This catch only resets local UI state defensively.
      setIsBackingUpEmulators(false);
      setEmulatorProgress(null);
    }
  };

  const visibleBackups = useMemo(() => {
    const filtered = search.trim()
      ? backups.filter((backup) =>
          backup.gameTitle.toLowerCase().includes(search.trim().toLowerCase())
        )
      : backups;

    const sorted = [...filtered];

    if (sortKey === "name") {
      sorted.sort((a, b) => a.gameTitle.localeCompare(b.gameTitle));
    } else if (sortKey === "size") {
      sorted.sort((a, b) => b.size - a.size);
    } else {
      sorted.sort((a, b) => b.modified.localeCompare(a.modified));
    }

    return sorted;
  }, [backups, search, sortKey]);

  const listScrollRef = useRef<HTMLDivElement>(null);

  const virtualizer = useVirtualizer({
    count: visibleBackups.length,
    getScrollElement: () => listScrollRef.current,
    estimateSize: () => BACKUP_ITEM_HEIGHT,
    overscan: 8,
  });

  const handleDownload = async (backup: CloudBackupEntry) => {
    const { filePaths, canceled } = await window.electron.showOpenDialog({
      properties: ["openDirectory"],
    });

    const destDir = filePaths?.[0];
    if (canceled || !destDir) return;

    setDownloadingPath(backup.path);
    setDownloadProgress(0);

    try {
      await window.electron.downloadCloudBackup(backup.path, destDir);
    } catch {
      // No showErrorToast here — same reasoning as the bulk-backup
      // handlers: on-cloud-backup-download-complete already fires with
      // success:false before this rejects, and its listener shows it.
      setDownloadingPath(null);
    }
  };

  const handleRestore = async (backup: CloudBackupEntry) => {
    setRestoringPath(backup.path);
    try {
      if (backup.emulatorSystem) {
        await window.electron.restoreEmulatorBackup(backup.path);
      } else {
        await window.electron.restoreYandexDiskBackup(
          backup.objectId,
          backup.shop,
          backup.path
        );
      }

      if (backup.emulatorSystem === "ps2-folder") {
        showSuccessToast(
          t("cloud_storage_restore_success", "Резервная копия восстановлена"),
          t(
            "cloud_storage_restore_ps2_folder_hint",
            "Если PCSX2 не подхватил карту сама — откройте Settings → Memory Cards в PCSX2 и назначьте эту папку на нужный порт."
          ),
          8000
        );
      } else {
        showSuccessToast(
          t("cloud_storage_restore_success", "Резервная копия восстановлена")
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "";
      if (message.includes("EMULATOR_RUNNING")) {
        showErrorToast(
          t(
            "cloud_storage_restore_emulator_running",
            "Закройте эмулятор перед восстановлением этого сохранения"
          )
        );
      } else {
        showErrorToast(
          t("cloud_storage_restore_error", "Ошибка восстановления")
        );
      }
    } finally {
      setRestoringPath(null);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;

    setIsDeleting(true);
    try {
      await window.electron.deleteCloudBackup(deleteTarget.path);
      showSuccessToast(t("cloud_storage_delete_success", "Резервная копия удалена"));
      setDeleteTarget(null);
      await load();
    } catch {
      showErrorToast(t("cloud_storage_delete_error", "Ошибка удаления"));
    } finally {
      setIsDeleting(false);
    }
  };

  if (!connected) {
    return null;
  }

  return (
    <div className="cloud-backups-manager">
      {usage && (
        <div className="cloud-backups-manager__usage">
          <span>
            {t("cloud_storage_usage_backups_count", "Резервных копий")}:{" "}
            {usage.backupsCount}
          </span>
          <span>
            {t("cloud_storage_usage_backups_size", "Общий объём")}:{" "}
            {formatBytes(usage.backupsSize)}
          </span>
          {usage.totalSpace > 0 && (
            <span>
              {t("cloud_storage_usage_disk", "Диск")}:{" "}
              {formatBytes(usage.usedSpace)} / {formatBytes(usage.totalSpace)}
            </span>
          )}
        </div>
      )}

      {usage &&
        usage.totalSpace > 0 &&
        (usage.usedSpace / usage.totalSpace) * 100 >=
          LOW_SPACE_WARNING_THRESHOLD_PERCENT && (
          <div className="cloud-backups-manager__low-space-warning">
            <AlertIcon size={14} />
            <span>
              {t("cloud_storage_low_space_warning", {
                percent: Math.round(
                  (usage.usedSpace / usage.totalSpace) * 100
                ),
                defaultValue:
                  "На Яндекс.Диске занято {{percent}}% места — новые бэкапы могут перестать загружаться",
              })}
            </span>
          </div>
        )}

      <div className="cloud-backups-manager__toolbar">
        <TextField
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t(
            "cloud_storage_search_placeholder",
            "Поиск по названию игры"
          )}
          rightContent={<SearchIcon size={14} />}
        />

        <SelectField
          value={sortKey}
          onChange={(e) => setSortKey(e.target.value as SortKey)}
          options={[
            { key: "date", value: "date", label: t("cloud_storage_sort_date", "По дате") },
            { key: "name", value: "name", label: t("cloud_storage_sort_name", "По названию") },
            { key: "size", value: "size", label: t("cloud_storage_sort_size", "По размеру") },
          ]}
        />

        <Button
          theme="outline"
          onClick={load}
          disabled={refreshing}
          tooltip={t("cloud_storage_refresh", "Обновить")}
        >
          <SyncIcon
            size={13}
            className={refreshing ? "cloud-backups-manager__refresh-icon--spinning" : ""}
          />
        </Button>

        <Button
          theme="outline"
          onClick={handleBackupAll}
          disabled={isBackingUpAll}
          tooltip={t(
            "cloud_storage_backup_all_tooltip",
            "Бэкап всех сохранений PC игр"
          )}
        >
          <UploadIcon size={13} />
          <span>{t("cloud_storage_backup_all", "PC")}</span>
        </Button>

        <Button
          theme="outline"
          onClick={handleBackupEmulatorSaves}
          disabled={isBackingUpEmulators}
          tooltip={t(
            "cloud_storage_backup_emulators_tooltip",
            "Бэкап всех сохранений PS игр"
          )}
        >
          <UploadIcon size={13} />
          <span>{t("cloud_storage_backup_emulators", "PS")}</span>
        </Button>
      </div>

      {isBackingUpAll && bulkProgress && (
        <div className="cloud-backups-manager__bulk-progress">
          <span className="cloud-backups-manager__bulk-progress-label">
            {t("cloud_storage_backup_all_progress", {
              done: bulkProgress.done,
              total: bulkProgress.total,
              defaultValue: "Бэкап: {{done}} из {{total}}",
            })}
          </span>
          <ProgressBar
            now={bulkProgress.done}
            max={Math.max(bulkProgress.total, 1)}
            label="backup-all-progress"
            completed={false}
            trackClassName="cloud-backups-manager__bulk-progress-track"
            barClassName="cloud-backups-manager__bulk-progress-bar"
          />
        </div>
      )}

      {isBackingUpEmulators && emulatorProgress && (
        <div className="cloud-backups-manager__bulk-progress">
          <span className="cloud-backups-manager__bulk-progress-label">
            {t("cloud_storage_backup_all_progress", {
              done: emulatorProgress.done,
              total: emulatorProgress.total,
              defaultValue: "Бэкап: {{done}} из {{total}}",
            })}
          </span>
          <ProgressBar
            now={emulatorProgress.done}
            max={Math.max(emulatorProgress.total, 1)}
            label="backup-emulators-progress"
            completed={false}
            trackClassName="cloud-backups-manager__bulk-progress-track"
            barClassName="cloud-backups-manager__bulk-progress-bar"
          />
        </div>
      )}

      {loadState === "loading" && (
        <p className="cloud-backups-manager__state-message">
          {t("cloud_storage_loading", "Загрузка списка резервных копий...")}
        </p>
      )}

      {loadState === "error" && (
        <p className="cloud-backups-manager__state-message cloud-backups-manager__state-message--error">
          {t("cloud_storage_load_error", "Не удалось получить список резервных копий")}
        </p>
      )}

      {loadState === "loaded" && visibleBackups.length === 0 && (
        <p className="cloud-backups-manager__state-message">
          {t("cloud_storage_empty", "Резервных копий пока нет")}
        </p>
      )}

      {visibleBackups.length > 0 && (
        <div className="cloud-backups-manager__list" ref={listScrollRef}>
          <div
            style={{
              height: `${virtualizer.getTotalSize()}px`,
              position: "relative",
            }}
          >
            {virtualizer.getVirtualItems().map((virtualItem) => {
              const backup = visibleBackups[virtualItem.index];
              return (
                <div
                  key={backup.path}
                  className="cloud-backups-manager__item"
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    right: 0,
                    height: `${BACKUP_ITEM_HEIGHT - 6}px`,
                    transform: `translateY(${virtualItem.start}px)`,
                  }}
                >
                  <div className="cloud-backups-manager__item-main">
                    <span className="cloud-backups-manager__item-title">
                      {backup.gameTitle}
                    </span>
                    <span className="cloud-backups-manager__item-meta">
                      {formatDate(backup.modified)} · {formatBytes(backup.size)}
                      {backup.metadata?.hostname &&
                        ` · ${backup.metadata.hostname}`}
                      {backup.metadata?.steamAppId &&
                        ` · AppID ${backup.metadata.steamAppId}`}
                      {backup.metadata?.gameVersion &&
                        ` · v${backup.metadata.gameVersion}`}
                      {backup.metadata?.platform &&
                        ` · ${backup.metadata.platform}`}
                    </span>

                    {downloadingPath === backup.path && (
                      <span className="cloud-backups-manager__item-progress">
                        {t("cloud_storage_downloading", "Загрузка")}:{" "}
                        {downloadProgress}%
                      </span>
                    )}
                  </div>

                  <DropdownMenu
                    align="end"
                    items={[
                      {
                        icon: <DownloadIcon size={16} />,
                        label: t("cloud_storage_download", "Скачать"),
                        onClick: () => handleDownload(backup),
                        disabled: downloadingPath === backup.path,
                      },
                      {
                        icon: <HistoryIcon size={16} />,
                        label: t("cloud_storage_restore", "Восстановить"),
                        onClick: () => handleRestore(backup),
                        disabled: restoringPath === backup.path,
                      },
                      {
                        icon: <TrashIcon size={16} />,
                        label: t("cloud_storage_delete", "Удалить"),
                        onClick: () => setDeleteTarget(backup),
                      },
                    ]}
                  >
                    <button
                      type="button"
                      className="cloud-backups-manager__item-menu"
                      aria-label={backup.gameTitle}
                    >
                      <KebabHorizontalIcon size={16} />
                    </button>
                  </DropdownMenu>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <ConfirmationModal
        visible={deleteTarget !== null}
        title={t("cloud_storage_delete_title", "Удалить резервную копию?")}
        descriptionText={t("cloud_storage_delete_description", {
          name: deleteTarget?.gameTitle ?? "",
          defaultValue:
            "Резервная копия «{{name}}» будет удалена без возможности восстановления.",
        })}
        confirmButtonLabel={t("cloud_storage_delete", "Удалить")}
        cancelButtonLabel={t("cancel_remove", "Отмена")}
        buttonsIsDisabled={isDeleting}
        onConfirm={handleDelete}
        onClose={() => setDeleteTarget(null)}
      />
    </div>
  );
}
