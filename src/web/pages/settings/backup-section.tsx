import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { filterUiPreferences, type DroppedPreference, type LibraryCategory, BACKUP_FILE_EXTENSION } from "../../../shared/backup.ts";
import { BACKUP_PROGRESS_POLL_MS } from "../../../shared/defaults.ts";
import type { BackupExportJobDto, RestoreApplyReport, RestoreInspectReport, RestoreProgress, UnreadableOriginalReason } from "../../../shared/dto/backup.ts";
import type { AppError } from "../../../shared/errors.ts";
import { formatBytes } from "../../../shared/units.ts";
import {
  backupKeys,
  cancelBackupExport,
  estimateBackup,
  fetchBackupExport,
  fetchRestoreReadiness,
  localUiPreferences,
  startBackupExport,
} from "../../api/backup.ts";
import { resolveEndpoint } from "../../api/client.ts";
import { useApi, useTaskHub } from "../../api/context.tsx";
import { appErrorOf } from "../../components/confirm-dialog.tsx";
import { ErrorView } from "../../components/error-view.tsx";
import {
  EVENT_RESTORE_PROGRESS,
  EVENT_SIDECAR_FAILED,
  EVENT_SIDECAR_RESTARTED,
  inspectBackup,
  onShellEvent,
  pickBackupDestination,
  localTimeStamp,
  pickRestoreOriginalsDir,
  restoreBackup,
  type PickedFile,
} from "../../desktop/bridge.ts";
import { useBackupBusy, useUpdateController, useUpdater } from "../../desktop/updater.ts";
import { useDesktop } from "../../desktop/use-desktop.ts";
import { formatDateTime } from "../../format.ts";
import { resetSubtitlePrefsMemory } from "../../player/subtitle-prefs.ts";
import { Button, buttonClass } from "../../ui/button.tsx";
import { Checkbox } from "../../ui/checkbox.tsx";
import { Loading } from "../../ui/feedback.tsx";
import { Modal } from "../../ui/modal.tsx";
import { Callout, FieldError, FieldHint, NOTE_TEXT_CLASS } from "../../ui/notice.tsx";
import { SettingsBlock } from "./settings-ui.tsx";
import { ImportPackButton, PackActiveNotice } from "../content-pack/pack-entry.tsx";

/**
 * `/settings/backup`: export a backup of the whole library, restore one onto a fresh library,
 * and content packs, in the same three cards in both run modes. The desktop client saves the
 * backup where the user picks and restores it through the shell (export, restore and an update
 * install exclude each other; the update controller carries the shared busy flag). A server
 * hands the backup to the browser as a download, and restoring it replaces the whole library,
 * which only the operator can do on the server with the service stopped, so its restore card
 * lists those steps instead.
 */
export function BackupSection() {
  const desktop = useDesktop();
  return (
    <div>
      <ExportCard desktop={desktop} />
      {desktop ? <RestoreCard /> : <ServerRestoreCard />}
      <ContentPackCard />
    </div>
  );
}

/** Content packs: import here; export starts from the Contents themselves, so this says where. */
function ContentPackCard() {
  const { t } = useTranslation();
  return (
    <SettingsBlock title={t("contentPack.entry.settingsTitle")} intro={t("contentPack.entry.settingsIntro")}>
      <PackActiveNotice className="mb-3" />
      <ImportPackButton testId="settings-pack-import" />
    </SettingsBlock>
  );
}

/** Whether an update download or install keeps backups out. */
function useUpdateBusy(): boolean {
  const update = useUpdater();
  return update.status === "downloading" || update.status === "installing";
}

function suggestedFileName(now: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  return `Amber-${stamp}.${BACKUP_FILE_EXTENSION}`;
}

/** The copy a server shows where the desktop client speaks of local files, by the desktop key. */
const SERVER_EXPORT_COPY = {
  "backup.export.intro": "backup.export.introServer",
  "backup.export.includeOriginals": "backup.export.includeOriginalsServer",
  "backup.export.estimateOriginals": "backup.export.estimateOriginalsServer",
  "backup.export.unreadableTitle": "backup.export.unreadableTitleServer",
  "backup.export.excludeUnreadable": "backup.export.excludeUnreadableServer",
  "backup.export.unreadableBlocking": "backup.export.unreadableBlockingServer",
  "backup.export.succeeded": "backup.export.succeededServer",
  "backup.export.failedAsset": "backup.export.failedAssetServer",
} as const;
type ExportCopyKey = keyof typeof SERVER_EXPORT_COPY;

function exportCopy(desktop: boolean): <K extends ExportCopyKey>(key: K) => K | (typeof SERVER_EXPORT_COPY)[K] {
  return (key) => (desktop ? key : SERVER_EXPORT_COPY[key]);
}

function ExportCard({ desktop }: { desktop: boolean }) {
  const { t } = useTranslation();
  const copy = exportCopy(desktop);
  const client = useApi();
  const controller = useUpdateController();
  const updateBusy = useUpdateBusy();
  const restoring = useBackupBusy("restore");
  const [includeOriginals, setIncludeOriginals] = useState(true);
  const [includeCache, setIncludeCache] = useState(false);
  const [excludeUnreadable, setExcludeUnreadable] = useState(false);
  // Originals a failed export found changed since import: still readable, so the estimate
  // cannot list them, yet only excluding them lets the next export succeed.
  const [changed, setChanged] = useState<ReadonlyArray<{ assetId: string; displayName: string }>>([]);
  const [jobId, setJobId] = useState<string | undefined>(undefined);
  const [accepted, setAccepted] = useState<DroppedPreference[]>([]);
  const [startError, setStartError] = useState<AppError | undefined>(undefined);
  const request = { includeOriginals, includeCache };
  const estimate = useQuery({ queryKey: backupKeys.estimate(request), queryFn: () => estimateBackup(client, request), enabled: jobId === undefined });
  const job = useQuery({
    queryKey: backupKeys.job(jobId ?? ""),
    queryFn: () => fetchBackupExport(client, jobId ?? ""),
    enabled: jobId !== undefined,
    refetchInterval: (query) => (query.state.data === undefined || query.state.data.status === "running" ? BACKUP_PROGRESS_POLL_MS : false),
  });
  const running = jobId !== undefined && (job.data === undefined || job.data.status === "running");
  useEffect(() => {
    controller.setBackupBusy("export", running);
    return () => controller.setBackupBusy("export", false);
  }, [controller, running]);
  const failedAsset = job.data?.status === "failed" && job.data.error?.class === "media_changed" ? job.data.failedAsset : undefined;
  const failedId = failedAsset?.assetId;
  const failedName = failedAsset?.displayName;
  useEffect(() => {
    if (failedId === undefined || failedName === undefined) return;
    setChanged((current) => (current.some((item) => item.assetId === failedId) ? current : [...current, { assetId: failedId, displayName: failedName }]));
    setExcludeUnreadable(false);
  }, [failedId, failedName]);
  const listed = estimate.data?.originals.unreadable ?? [];
  const unreadable: ReadonlyArray<{ assetId: string; displayName: string; reason: UnreadableOriginalReason | "changed" }> = includeOriginals
    ? [...listed, ...changed.filter((item) => !listed.some((entry) => entry.assetId === item.assetId)).map((item) => ({ ...item, reason: "changed" as const }))]
    : [];
  const blockedByUnreadable = unreadable.length > 0 && !excludeUnreadable;
  const start = useMutation({
    mutationFn: async () => {
      // A server writes the archive itself and offers it as a download once it is complete.
      const picked = desktop ? await pickBackupDestination(suggestedFileName(new Date())) : undefined;
      if (picked === null) return;
      const answer = await startBackupExport(client, {
        ...(picked === undefined ? {} : { grant: picked.grant }),
        includeOriginals,
        includeCache,
        excludeOriginals: excludeUnreadable ? unreadable.map((item) => item.assetId) : [],
        uiPreferences: localUiPreferences(),
      });
      setAccepted(answer.preferencesDropped);
      setJobId(answer.jobId);
    },
    onMutate: () => setStartError(undefined),
    onError: (error) => setStartError(appErrorOf(error)),
  });
  const cancel = useMutation({ mutationFn: (id: string) => cancelBackupExport(client, id), onSuccess: () => void job.refetch() });
  const disabled = updateBusy || restoring || running || start.isPending || estimate.data === undefined || blockedByUnreadable;
  const total = estimate.data === undefined ? 0 : estimate.data.database.bytes + (includeOriginals ? estimate.data.originals.bytes : 0) + (includeCache ? estimate.data.cache.bytes : 0);
  return (
    <SettingsBlock title={t("backup.export.title")} intro={t(copy("backup.export.intro"))}>
      <div className="mb-3 flex flex-col items-start gap-2">
        <Checkbox checked={includeOriginals} disabled={running} onChange={(event) => setIncludeOriginals(event.target.checked)} data-testid="backup-include-originals">
          {t(copy("backup.export.includeOriginals"))}
        </Checkbox>
        <Checkbox checked={includeCache} disabled={running} onChange={(event) => setIncludeCache(event.target.checked)} data-testid="backup-include-cache">
          {t("backup.export.includeCache")}
        </Checkbox>
      </div>
      <div className="mb-3 text-sm" data-testid="backup-estimate">
        <p className="mb-1 text-xs font-medium text-muted">{t("backup.export.estimate")}</p>
        {estimate.data === undefined ? (
          estimate.error === null ? (
            <p className="text-muted">{t("backup.export.estimating")}</p>
          ) : (
            <ErrorView error={appErrorOf(estimate.error)} />
          )
        ) : (
          <ul className="text-muted">
            <li>{t("backup.export.estimateDatabase", { size: formatBytes(estimate.data.database.bytes) })}</li>
            {includeOriginals ? <li>{t(copy("backup.export.estimateOriginals"), { count: estimate.data.originals.count, size: formatBytes(estimate.data.originals.bytes) })}</li> : null}
            {includeCache ? <li>{t("backup.export.estimateCache", { count: estimate.data.cache.count, size: formatBytes(estimate.data.cache.bytes) })}</li> : null}
            <li className="text-text">{t("backup.export.estimateTotal", { size: formatBytes(total) })}</li>
          </ul>
        )}
      </div>
      {unreadable.length === 0 ? null : (
        // Export cannot go on until these are dealt with, so a boxed caution rather than a quiet note.
        <Callout tone="warn" className="mb-3" title={t(copy("backup.export.unreadableTitle"), { count: unreadable.length })} testId="backup-unreadable">
          <ul className="mb-2 list-disc pl-5 text-muted">
            {unreadable.map((item) => (
              <li key={item.assetId}>
                {item.displayName} · {t(`backup.export.unreadableReason.${item.reason}`)}
              </li>
            ))}
          </ul>
          <Checkbox
            checked={excludeUnreadable}
            onChange={(event) => setExcludeUnreadable(event.target.checked)}
            aria-describedby={blockedByUnreadable ? "backup-unreadable-blocking" : undefined}
            data-testid="backup-exclude-unreadable"
          >
            {t(copy("backup.export.excludeUnreadable"))}
          </Checkbox>
          {blockedByUnreadable ? (
            <FieldError id="backup-unreadable-blocking" className="mt-1.5">
              {t(copy("backup.export.unreadableBlocking"))}
            </FieldError>
          ) : null}
        </Callout>
      )}
      <div className="mb-3 flex flex-col gap-2" data-testid="backup-notice">
        {/* The file leaves Amber unprotected: to be read before exporting, so it is boxed. */}
        <Callout tone="warn" density="compact">
          {t("backup.export.unencrypted")}
        </Callout>
        <ul className={`list-disc pl-5 ${NOTE_TEXT_CLASS}`}>
          <li>{t("backup.export.noSecrets")}</li>
          <li>{t("backup.export.timePoint")}</li>
        </ul>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={disabled} loading={start.isPending} onClick={() => start.mutate()} data-testid="backup-export-start">
          <Download size={14} aria-hidden="true" />
          {t("backup.export.start")}
        </Button>
        {updateBusy ? <span className="text-note text-muted">{t("backup.export.blockedByUpdate")}</span> : null}
        {restoring ? <span className="text-note text-muted">{t("backup.export.blockedByRestore")}</span> : null}
      </div>
      {startError === undefined ? null : (
        <div className="mt-3">
          <ErrorView error={startError} />
        </div>
      )}
      {job.data === undefined ? null : (
        <ExportJobView job={job.data} desktop={desktop} dropped={accepted} onCancel={() => cancel.mutate(job.data.jobId)} cancelling={cancel.isPending} />
      )}
    </SettingsBlock>
  );
}

function DroppedList(props: { dropped: readonly DroppedPreference[] }) {
  const { t } = useTranslation();
  if (props.dropped.length === 0) return null;
  return (
    <div className={`mt-2 ${NOTE_TEXT_CLASS}`} data-testid="backup-dropped">
      <p>{t("backup.export.droppedTitle", { count: props.dropped.length })}</p>
      <ul className="list-disc pl-5">
        {props.dropped.map((item) => (
          <li key={item.key}>
            <span className="font-mono">{item.key}</span> · {t(`backup.export.droppedReason.${item.reason}`)}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ExportJobView(props: { job: BackupExportJobDto; desktop: boolean; dropped: readonly DroppedPreference[]; onCancel: () => void; cancelling: boolean }) {
  const { t } = useTranslation();
  const { job } = props;
  const copy = exportCopy(props.desktop);
  const phase = !props.desktop && job.phase === "originals" ? t("backup.export.phaseOriginalsServer") : t(`backup.export.phase.${job.phase}`);
  return (
    <div className="mt-3 rounded-md border border-line p-3 text-sm" data-testid="backup-export-job" data-status={job.status}>
      {job.status === "running" ? (
        <>
          <p className="mb-1">
            {t("backup.export.running")} · {phase}
          </p>
          <progress className="h-1.5 w-full" max={Math.max(1, job.bytesTotal)} value={Math.min(job.bytesDone, job.bytesTotal)} />
          <p className="mt-1 text-xs text-muted">
            {t("backup.export.progress", { done: formatBytes(job.bytesDone), total: formatBytes(job.bytesTotal), filesDone: job.filesDone, filesTotal: job.filesTotal })}
          </p>
          <Button size="sm" className="mt-2" loading={props.cancelling} onClick={props.onCancel} data-testid="backup-export-cancel">
            {t("backup.export.cancel")}
          </Button>
        </>
      ) : null}
      {job.status === "succeeded" && job.result !== undefined ? (
        <>
          <p>{t(copy("backup.export.succeeded"), { size: formatBytes(job.result.sizeBytes), originals: job.result.originals, cache: job.result.cache })}</p>
          {props.desktop ? null : <ServerDownload result={job.result} />}
          <DroppedList dropped={job.result.preferencesDropped} />
        </>
      ) : null}
      {job.status === "cancelled" ? <p>{t("backup.export.cancelled")}</p> : null}
      {job.status === "failed" ? (
        <>
          <p className="mb-2">{t("backup.export.failed")}</p>
          {job.error === undefined ? null : <ErrorView error={job.error} />}
          {job.failedAsset === undefined ? null : <p className="mt-2 text-note">{t(copy("backup.export.failedAsset"), { name: job.failedAsset.displayName })}</p>}
        </>
      ) : null}
      {job.status === "running" ? <DroppedList dropped={props.dropped} /> : null}
    </div>
  );
}

/**
 * A server's finished backup: a plain link the browser saves to disk itself, chunk by chunk,
 * outside the page, until one whole download or the expiry removes the file on the server.
 */
function ServerDownload(props: { result: NonNullable<BackupExportJobDto["result"]> }) {
  const { t, i18n } = useTranslation();
  const client = useApi();
  const { result } = props;
  const expired = result.expiresAt !== undefined && result.expiresAt <= Date.now();
  if (result.downloadPath === undefined || result.fileName === undefined || expired) {
    return <p className={`mt-2 ${NOTE_TEXT_CLASS}`} data-testid="backup-download-gone">{t("backup.export.downloadGone")}</p>;
  }
  return (
    <div className="mt-3 flex flex-col items-start gap-1.5">
      <a href={client.url(result.downloadPath)} download={result.fileName} className={`${buttonClass("primary")} max-w-full`} data-testid="backup-download">
        <Download size={14} aria-hidden="true" className="shrink-0" />
        <span className="truncate">{t("backup.export.download", { name: result.fileName })}</span>
      </a>
      {result.expiresAt === undefined ? null : <p className={NOTE_TEXT_CLASS}>{t("backup.export.downloadHint", { time: formatDateTime(result.expiresAt, i18n.language) })}</p>}
    </div>
  );
}

const CATEGORY_GROUPS: ReadonlyArray<readonly ["library" | "models" | "accounts" | "usage" | "other", readonly LibraryCategory[]]> = [
  ["library", ["content", "collection", "import_batch", "task", "media_asset", "transcript_revision", "transcript_draft", "note", "chat_thread"]],
  ["models", ["provider_profile", "asr_provider_profile", "other_model_profile", "terminology_set", "summary_template", "prompt_override_version"]],
  ["accounts", ["platform_account", "secret"]],
  ["usage", ["token_usage", "asr_usage"]],
  ["other", ["network_allowlist", "pending_file_delete", "cache_root"]],
];

type RestoreStage =
  | { step: "idle" }
  | { step: "inspected"; archive: PickedFile; report: RestoreInspectReport; originals?: PickedFile }
  | { step: "running"; progress?: RestoreProgress }
  | { step: "done"; report: RestoreApplyReport; preferences?: { applied: number; failed: number; dropped: number } }
  | { step: "refused"; reason: string };

/** Writes the restored UI preferences after re-checking them against the whitelist; a failed write is only counted. */
function applyPreferences(candidates: Readonly<Record<string, string>>, droppedByRestore: number): { applied: number; failed: number; dropped: number } {
  const { accepted, dropped } = filterUiPreferences(candidates);
  let applied = 0;
  let failed = 0;
  for (const [key, value] of Object.entries(accepted)) {
    try {
      localStorage.setItem(key, value);
      applied += 1;
    } catch {
      failed += 1;
    }
  }
  // Mounted subtitle views re-read their preferences.
  resetSubtitlePrefsMemory();
  return { applied, failed, dropped: dropped.length + droppedByRestore };
}

function RestoreCard() {
  const { t, i18n } = useTranslation();
  const client = useApi();
  const queryClient = useQueryClient();
  const hub = useTaskHub();
  const controller = useUpdateController();
  const updateBusy = useUpdateBusy();
  const readiness = useQuery({ queryKey: backupKeys.readiness, queryFn: () => fetchRestoreReadiness(client) });
  const [stage, setStage] = useState<RestoreStage>({ step: "idle" });
  const [confirming, setConfirming] = useState(false);
  const [pickError, setPickError] = useState<string | undefined>(undefined);
  const running = stage.step === "running";
  useEffect(() => {
    controller.setBackupBusy("restore", running);
    return () => controller.setBackupBusy("restore", false);
  }, [controller, running]);
  const exportBusy = useBackupBusy("export");

  const pick = async (): Promise<void> => {
    setPickError(undefined);
    try {
      const inspected = await inspectBackup();
      if (inspected !== null) setStage({ step: "inspected", archive: inspected.archive, report: inspected.report });
    } catch (error) {
      setPickError(error instanceof Error ? error.message : String(error));
    }
  };
  const pickOriginals = async (): Promise<void> => {
    if (stage.step !== "inspected") return;
    setPickError(undefined);
    try {
      const picked = await pickRestoreOriginalsDir(localTimeStamp(new Date()));
      if (picked !== null) setStage({ ...stage, originals: picked });
    } catch (error) {
      setPickError(error instanceof Error ? error.message : String(error));
    }
  };

  const restoringRef = useRef(false);
  const run = async (): Promise<void> => {
    if (stage.step !== "inspected" || restoringRef.current) return;
    restoringRef.current = true;
    const { archive, originals } = stage;
    setConfirming(false);
    setStage({ step: "running" });
    // Subscribed before the command starts: the shell may announce the restart before it answers.
    let backendBack: () => void = () => undefined;
    const backend = new Promise<void>((resolve) => {
      backendBack = resolve;
    });
    const unsubscribers = await Promise.all([
      onShellEvent<RestoreProgress>(EVENT_RESTORE_PROGRESS, (progress) => setStage({ step: "running", progress })),
      onShellEvent(EVENT_SIDECAR_RESTARTED, () => backendBack()),
      onShellEvent(EVENT_SIDECAR_FAILED, () => backendBack()),
    ]);
    try {
      const report = await restoreBackup(archive.grant, originals?.grant ?? null);
      // The shell restarts the sidecar before answering; follow it whether or not its event arrived.
      await Promise.race([
        backend,
        resolveEndpoint().then((endpoint) => {
          client.setEndpoint(endpoint);
          hub.reconnect();
        }),
      ]);
      const preferences = report.ok ? applyPreferences(report.preferences.candidates, report.preferences.dropped.length) : undefined;
      setStage(preferences === undefined ? { step: "done", report } : { step: "done", report, preferences });
      await queryClient.invalidateQueries();
    } catch (error) {
      setStage({ step: "refused", reason: error instanceof Error ? error.message : String(error) });
    } finally {
      for (const unsubscribe of unsubscribers) unsubscribe();
      restoringRef.current = false;
    }
  };

  const inspectedHeader = stage.step === "inspected" && stage.report.ok ? stage.report.header : undefined;
  // A server's backup restores only to a server; the restore command would refuse it as well.
  const otherMode = inspectedHeader !== undefined && inspectedHeader.mode !== "local";
  const header = otherMode ? undefined : inspectedHeader;
  const needsOriginalsDir = header !== undefined && header.originals.length > 0;
  const ready = header !== undefined && (!needsOriginalsDir || (stage.step === "inspected" && stage.originals !== undefined));
  const fresh = readiness.data?.fresh === true;
  const blocked = updateBusy || exportBusy || running;
  const replaces = (readiness.data?.willReplace.length ?? 0) > 0;
  return (
    <SettingsBlock title={t("backup.restore.title")} intro={t("backup.restore.intro")}>
      {readiness.data === undefined ? (
        readiness.error === null ? (
          <Loading />
        ) : (
          <ErrorView error={appErrorOf(readiness.error)} />
        )
      ) : fresh ? null : (
        // Why restoring is unavailable here: to be read before trying, so it is boxed.
        <Callout tone="info" className="mb-3" testId="restore-not-fresh">
          <p>{t("backup.restore.notFresh")}</p>
          <p className="mb-2">{t("backup.restore.notFreshHowTo")}</p>
          <details className="mb-2 text-note" data-testid="restore-clear-help">
            <summary className="cursor-pointer text-muted">{t("backup.restore.clearHelpTitle")}</summary>
            <p className="mt-1 text-danger">{t("backup.restore.clearHelpBody")}</p>
          </details>
          <p className="mb-1 text-xs font-medium text-muted">{t("backup.restore.nonEmptyTitle")}</p>
          <ul className="list-disc pl-5 text-xs text-muted">
            {CATEGORY_GROUPS.map(([group, categories]) => {
              const present = categories.filter((category) => readiness.data.nonEmpty.includes(category));
              return present.length === 0 ? null : (
                <li key={group}>
                  {t("backup.restore.groupLine", {
                    group: t(`backup.restore.group.${group}`),
                    items: present.map((category) => t(`backup.restore.category.${category}`)).join(t("backup.restore.itemSeparator")),
                  })}
                </li>
              );
            })}
          </ul>
        </Callout>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={!fresh || blocked} onClick={() => void pick()} data-testid="restore-pick">
          {t("backup.restore.pick")}
        </Button>
        {updateBusy ? <span className="text-note text-muted">{t("backup.export.blockedByUpdate")}</span> : null}
      </div>
      {pickError === undefined ? null : (
        <Callout tone="error" announce="alert" className="mt-2">
          {t("backup.restore.shellRefused", { reason: pickError })}
        </Callout>
      )}
      {stage.step === "inspected" && !stage.report.ok ? (
        <div className="mt-3">
          <ErrorView error={stage.report.error} />
        </div>
      ) : null}
      {otherMode ? (
        <Callout tone="error" announce="alert" className="mt-3" testId="restore-other-mode">
          {t("backup.restore.otherMode")}
        </Callout>
      ) : null}
      {header === undefined ? null : (
        <div className="mt-3 rounded-md border border-line p-3 text-sm" data-testid="restore-summary">
          <p className="mb-1 font-medium">
            {t("backup.restore.summaryTitle")} <span className="ml-1 rounded bg-sunken px-1.5 py-0.5 text-xs text-muted">{t("backup.restore.unverified")}</span>
          </p>
          <ul className="text-muted">
            <li>{t("backup.restore.summaryVersion", { version: header.amberVersion })}</li>
            <li>{t("backup.restore.summaryTime", { time: formatDateTime(header.createdAt, i18n.language) })}</li>
            <li>{t("backup.restore.summaryCounts", { contents: header.counts.contents, collections: header.counts.collections, notes: header.counts.notes })}</li>
            <li>{header.originals.length > 0 ? t("backup.restore.summaryOriginals", { count: header.originals.length }) : t("backup.restore.summaryNoOriginals")}</li>
            <li>{header.cache.length > 0 ? t("backup.restore.summaryCache", { count: header.cache.length }) : t("backup.restore.summaryNoCache")}</li>
          </ul>
          {needsOriginalsDir ? (
            <div className="mt-3">
              <Button size="sm" disabled={blocked} onClick={() => void pickOriginals()} aria-describedby="restore-originals-hint" data-testid="restore-pick-originals">
                {t("backup.restore.pickOriginalsDir")}
              </Button>
              <FieldHint id="restore-originals-hint" className="mt-1.5">
                {t("backup.restore.originalsDirHint")}
              </FieldHint>
              {stage.step === "inspected" && stage.originals !== undefined ? (
                <p className="mt-1 text-note" data-testid="restore-originals-dir">
                  {t("backup.restore.originalsDirChosen", { path: stage.originals.path })}
                </p>
              ) : null}
            </div>
          ) : null}
          <Button variant="primary" className="mt-3" disabled={!ready || blocked} onClick={() => setConfirming(true)} data-testid="restore-start">
            {t("backup.restore.start")}
          </Button>
        </div>
      )}
      <Modal
        open={confirming}
        onOpenChange={setConfirming}
        title={t("backup.restore.confirmTitle")}
        footer={
          <>
            <Button onClick={() => setConfirming(false)}>{t("common.action.cancel")}</Button>
            {/* Replacing the listed settings cannot be undone, so that case takes the destructive look. */}
            <Button variant={replaces ? "danger-solid" : "primary"} onClick={() => void run()} data-testid="restore-confirm-start">
              {t("backup.restore.confirm")}
            </Button>
          </>
        }
      >
        <div className="text-sm" data-testid="restore-confirm">
          {!replaces ? (
            <p className="mb-2">{t("backup.restore.confirmReplaceNone")}</p>
          ) : (
            <>
              <p className="mb-1">{t("backup.restore.confirmReplace")}</p>
              <ul className="mb-2 list-disc pl-5">
                {(readiness.data?.willReplace ?? []).map((setting) => (
                  <li key={setting}>{t(`backup.restore.replace.${setting}`)}</li>
                ))}
              </ul>
            </>
          )}
          <ul className="list-disc pl-5 text-muted">
            <li>{t("backup.restore.confirmKeys")}</li>
            <li>{t("backup.restore.confirmPlatforms")}</li>
            <li>{t("backup.restore.confirmBackend")}</li>
          </ul>
        </div>
      </Modal>
      {stage.step === "running" ? <RestoreOverlay progress={stage.progress} /> : null}
      {stage.step === "done" ? <RestoreResult report={stage.report} preferences={stage.preferences} /> : null}
      {stage.step === "refused" ? (
        <Callout tone="error" announce="alert" className="mt-3">
          {t("backup.restore.shellRefused", { reason: stage.reason })}
        </Callout>
      ) : null}
    </SettingsBlock>
  );
}

/** Shell commands shown for the operator to copy; never run from the page. */
function CommandLine(props: { children: string; testId: string }) {
  return (
    <pre className="mt-1 overflow-x-auto rounded bg-sunken px-2 py-1.5 font-mono text-xs whitespace-pre-wrap break-all" data-testid={props.testId}>
      {props.children}
    </pre>
  );
}

/**
 * Server mode: restoring replaces the whole library, so it is the offline command run on the
 * server with the service stopped, never an upload from the page. The card lists the steps
 * with the commands as they are typed.
 */
function ServerRestoreCard() {
  const { t } = useTranslation();
  return (
    <SettingsBlock title={t("backup.restore.title")} intro={t("backup.restore.introServer")}>
      <ol className="list-decimal space-y-2 pl-5 text-sm" data-testid="restore-server-steps">
        <li>{t("backup.restore.serverSteps.prepare")}</li>
        <li>{t("backup.restore.serverSteps.stop")}</li>
        <li>
          {t("backup.restore.serverSteps.apply")}
          <CommandLine testId="restore-server-apply">{t("backup.restore.serverSteps.applyCommand")}</CommandLine>
        </li>
        <li>
          {t("backup.restore.serverSteps.resetPassword")}
          <CommandLine testId="restore-server-reset-password">{t("backup.restore.serverSteps.resetPasswordCommand")}</CommandLine>
        </li>
        <li>
          {t("backup.restore.serverSteps.start")}
          <CommandLine testId="restore-server-start">{t("backup.restore.serverSteps.startSetting")}</CommandLine>
        </li>
      </ol>
      <p className={`mt-3 ${NOTE_TEXT_CLASS}`}>{t("backup.restore.serverAfter")}</p>
    </SettingsBlock>
  );
}

function RestoreOverlay(props: { progress: RestoreProgress | undefined }) {
  const { t } = useTranslation();
  const { progress } = props;
  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/40" role="alertdialog" aria-busy="true" data-testid="restore-overlay">
      <div className="w-80 rounded-lg border border-line bg-surface p-4 text-sm shadow-xl">
        <p className="mb-2 font-medium">{t("backup.restore.running")}</p>
        {progress === undefined ? (
          <p className={NOTE_TEXT_CLASS}>{t("backup.restore.waitingBackend")}</p>
        ) : (
          <>
            <progress className="h-1.5 w-full" max={Math.max(1, progress.total)} value={Math.min(progress.done, progress.total)} />
            <p className="mt-1 text-xs text-muted">{t("backup.restore.progress", { phase: t(`backup.restore.phase.${progress.phase}`), done: progress.done, total: progress.total })}</p>
          </>
        )}
      </div>
    </div>
  );
}

function RestoreResult(props: { report: RestoreApplyReport; preferences: { applied: number; failed: number; dropped: number } | undefined }) {
  const { t } = useTranslation();
  const { report } = props;
  if (!report.ok) {
    return (
      <div className="mt-3 text-sm" data-testid="restore-result" data-ok="false">
        <p className="mb-2">{t("backup.restore.failed")}</p>
        <ErrorView error={report.error} />
      </div>
    );
  }
  const { restored } = report;
  return (
    <div className="mt-3 rounded-md border border-line p-3 text-sm" data-testid="restore-result" data-ok="true">
      <p className="mb-1 font-medium">{t("backup.restore.succeeded")}</p>
      <p>{t("backup.restore.summary", { contents: restored.contents, collections: restored.collections, notes: restored.notes, originals: restored.originals, cache: restored.cache })}</p>
      {restored.missingOriginals === 0 ? null : <p className="text-muted">{t("backup.restore.missingOriginals", { count: restored.missingOriginals })}</p>}
      {restored.profilesNeedingCredentials === 0 ? null : <p className="text-muted">{t("backup.restore.profilesNeedingCredentials", { count: restored.profilesNeedingCredentials })}</p>}
      {report.originalsDir === null ? null : <p className="text-muted">{t("backup.restore.originalsDir", { path: report.originalsDir })}</p>}
      {props.preferences === undefined ? null : (
        <p className="text-muted" data-testid="restore-preferences">
          {t("backup.restore.preferences", props.preferences)}
        </p>
      )}
    </div>
  );
}
