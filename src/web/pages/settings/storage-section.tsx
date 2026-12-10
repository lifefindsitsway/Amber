import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { X } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router";
import { z } from "zod";
import {
  CONCURRENCY_LIMITS,
  instanceSettingsDtoSchema,
  type ConcurrencyKey,
  type InstanceSettingKey,
  type InstanceSettingsDto,
  type InstanceSettingsPatch,
} from "../../../shared/dto/instance-settings.ts";
import { CACHE_MIGRATION_REFRESH_MS } from "../../../shared/defaults.ts";
import { cacheLocationDtoSchema, type CacheHoldDto, type CacheLocationDto, type CacheLocationPut } from "../../../shared/dto/local-media.ts";
import { isCacheDirReason, type AppError } from "../../../shared/errors.ts";
import { COVER_BACKFILL_FAILURE_REASONS, type CoverBackfillJobDto, type CoverBackfillStatusDto } from "../../../shared/dto/cover-backfill.ts";
import { UPLOAD_RETENTION_POLICIES, type UploadRetentionPolicy } from "../../../shared/enums.ts";
import { BYTES_PER_GB, formatBytes } from "../../../shared/units.ts";
import { ApiError } from "../../api/client.ts";
import { useApi } from "../../api/context.tsx";
import { queryKeys, useInstanceSettings, useVersion } from "../../api/queries.ts";
import { allowCacheDir, openFolder, pickCacheDir, type PickedFile } from "../../desktop/bridge.ts";
import { burnFileName, burnOutputFormat, burnOutputsKey, deleteBurnProduct, saveBurnProduct, useBurnOutputs } from "../../desktop/burn-outputs.ts";
import { cacheLocationKey } from "../../desktop/cached-media.ts";
import { useDesktop } from "../../desktop/use-desktop.ts";
import { formatDateTime } from "../../format.ts";
import { appErrorOf } from "../../components/confirm-dialog.tsx";
import { ErrorView } from "../../components/error-view.tsx";
import { Button, buttonClass } from "../../ui/button.tsx";
import { Loading, SkeletonRows } from "../../ui/feedback.tsx";
import { Modal } from "../../ui/modal.tsx";
import { NativeSelect } from "../../ui/native-select.tsx";
import { Callout, InlineNote, NOTE_TEXT_CLASS } from "../../ui/notice.tsx";
import { TextInput } from "../../ui/text-field.tsx";
import { Tooltip } from "../../ui/tooltip.tsx";
import { useAutoDismiss } from "../../use-auto-dismiss.ts";
import { coverBackfillActive, useCoverBackfill, useCoverBackfillAction, type CoverBackfillAction } from "./cover-backfill-api.ts";
import { ConfirmButton, Field, RequestError, SettingsBlock } from "./settings-ui.tsx";

/** Shown in this order: the task limit decides queueing, the other two pace the work inside tasks. */
const CONCURRENCY_FIELDS = ["concurrencyPipeline"] as const;
const DISK_FIELDS = ["maxDataGB", "lowWaterFreeGB", "lowWaterFreeRatio"] as const;
type NumericField = (typeof CONCURRENCY_FIELDS)[number] | (typeof DISK_FIELDS)[number];

/**
 * `/settings/storage`: the instance parameters (the single user of either run mode is the
 * administrator), the covers, the media cache directory and the subtitled video exports. A
 * local instance outside the client shows neither of the last two, since saving and managing
 * those files there takes the shell.
 */
export function StorageSection() {
  const { t } = useTranslation();
  const version = useVersion();
  const server = version.data?.mode === "server";
  const desktop = useDesktop();
  return (
    <div>
      <p className={`mb-4 ${NOTE_TEXT_CLASS}`}>{t("settings.storage.intro")}</p>
      {version.isPending ? <Loading /> : <InstanceSettingsEditor />}
      <CoverBackfillBlock />
      {desktop || server ? <CacheLocationBlock desktop={desktop} /> : null}
      {desktop || server ? <BurnOutputsBlock desktop={desktop} /> : null}
    </div>
  );
}

/**
 * The instance parameters editor (admin only; others see why it is unavailable), with the offer
 * to drop the old free-ratio default.
 */
function InstanceSettingsEditor() {
  const { t } = useTranslation();
  const instance = useInstanceSettings();
  return (
    <>
      {instance.isPending ? <Loading /> : null}
      {instance.data === undefined ? (
        instance.error instanceof ApiError && instance.error.error.class === "forbidden" ? (
          <InlineNote className="mb-4">{t("settings.storage.forbidden")}</InlineNote>
        ) : (
          <RequestError error={instance.error} />
        )
      ) : (
        <>
          <ConcurrencyBlock settings={instance.data} />
          <InstanceBlock
            settings={instance.data}
            title={t("settings.storage.diskTitle")}
            fields={DISK_FIELDS}
            retention
            notice={<LowWaterRatioHint settings={instance.data} />}
            footer={<DiskExplainer />}
          />
        </>
      )}
    </>
  );
}

/** Anchor of the concurrency block; the task panel's "adjust" link lands here. */
const CONCURRENCY_ANCHOR = "concurrency";

/**
 * The concurrency setting: only the number of Tasks processed at once, since model requests
 * and local heavy work are paced by the system. Arriving through `#concurrency` scrolls here and focuses the
 * first editable input once per navigation: the block only mounts after the settings
 * arrived, so the anchor is in place by then, and later refetches do not pull the page back.
 */
function ConcurrencyBlock({ settings }: { settings: InstanceSettingsDto }) {
  const { t } = useTranslation();
  const location = useLocation();
  const anchor = useRef<HTMLDivElement>(null);
  const handled = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (location.hash !== `#${CONCURRENCY_ANCHOR}` || handled.current === location.key) return;
    handled.current = location.key;
    const block = anchor.current;
    if (block === null) return;
    // jsdom has no layout and therefore no scrollIntoView.
    if (typeof block.scrollIntoView === "function") block.scrollIntoView({ block: "start" });
    block.querySelector<HTMLInputElement>("input:not([disabled])")?.focus();
  }, [location.hash, location.key]);
  return (
    <div id={CONCURRENCY_ANCHOR} ref={anchor} data-testid="instance-concurrency">
      <InstanceBlock settings={settings} title={t("settings.storage.concurrencyTitle")} intro={t("settings.storage.concurrencyIntro")} fields={CONCURRENCY_FIELDS} singleColumn />
    </div>
  );
}

function isConcurrencyKey(key: NumericField): key is ConcurrencyKey {
  return key in CONCURRENCY_LIMITS;
}

/** Whether `text` is an accepted value for `key`; concurrency takes whole numbers within its range. */
function validValue(key: NumericField, text: string): boolean {
  const value = Number(text);
  if (text.trim() === "" || !Number.isFinite(value)) return false;
  return !isConcurrencyKey(key) || (Number.isInteger(value) && value >= 1 && value <= CONCURRENCY_LIMITS[key]);
}

/**
 * One block of instance parameters with its own save, which PATCHes only the fields of this
 * block the user changed; values set by environment variables stay read-only.
 */
function InstanceBlock(props: {
  settings: InstanceSettingsDto;
  title: string;
  intro?: string;
  fields: readonly NumericField[];
  retention?: boolean;
  /** One field per row, for fields whose hints are too long to pair. */
  singleColumn?: boolean;
  /** Shown above the fields. */
  notice?: ReactNode;
  /** Shown below the fields, above the save button. */
  footer?: ReactNode;
}) {
  const { settings } = props;
  const { t } = useTranslation();
  const client = useApi();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<Partial<Record<NumericField, string>>>({});
  const [retention, setRetention] = useState<UploadRetentionPolicy | undefined>(undefined);
  const locked = (key: InstanceSettingKey): boolean => settings.envOverridden.includes(key);
  const patch: InstanceSettingsPatch = {};
  let invalid = false;
  for (const key of props.fields) {
    const text = draft[key];
    if (text === undefined || locked(key)) continue;
    if (validValue(key, text)) {
      patch[key] = Number(text);
    } else {
      invalid = true;
    }
  }
  if (props.retention === true && retention !== undefined && !locked("uploadRetentionDefault")) {
    patch.uploadRetentionDefault = retention;
  }
  const save = useMutation({
    mutationFn: () => client.patch("/api/instance-settings", instanceSettingsDtoSchema, { body: patch }),
    onSuccess: (next) => {
      queryClient.setQueryData(queryKeys.instanceSettings, next);
      setDraft({});
      setRetention(undefined);
    },
  });
  const hint = (key: NumericField): string | undefined => {
    const range = isConcurrencyKey(key)
      ? t(`settings.storage.${key}Hint`, { max: CONCURRENCY_LIMITS[key] })
      : undefined;
    if (!locked(key)) return range;
    return range === undefined ? t("settings.storage.fromEnv") : `${t("settings.storage.fromEnv")} · ${range}`;
  };
  return (
    <SettingsBlock title={props.title} {...(props.intro === undefined ? {} : { intro: props.intro })}>
      {props.notice}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!invalid && Object.keys(patch).length > 0) save.mutate();
        }}
      >
        <div className={props.singleColumn === true ? "grid grid-cols-1" : "grid grid-cols-1 gap-x-4 sm:grid-cols-2"}>
          {props.fields.map((key) => {
            const text = draft[key];
            const bad = text !== undefined && !locked(key) && !validValue(key, text);
            return (
              <Field key={key} label={t(`settings.storage.${key}`)} hint={hint(key)} htmlFor={`instance-${key}`}>
                <TextInput
                  id={`instance-${key}`}
                  className="w-full"
                  disabled={locked(key)}
                  invalid={bad}
                  value={text ?? String(settings[key])}
                  onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}
                  {...(isConcurrencyKey(key) ? { type: "number", min: 1, max: CONCURRENCY_LIMITS[key], step: 1 } : { inputMode: "decimal" as const })}
                />
              </Field>
            );
          })}
          {props.retention === true ? (
            <Field
              label={t("settings.storage.uploadRetentionDefault")}
              hint={locked("uploadRetentionDefault") ? t("settings.storage.fromEnv") : undefined}
              htmlFor="instance-retention"
            >
              <NativeSelect
                id="instance-retention"
                className="w-full"
                disabled={locked("uploadRetentionDefault")}
                value={retention ?? settings.uploadRetentionDefault}
                onChange={(event) => setRetention(event.target.value as UploadRetentionPolicy)}
              >
                {UPLOAD_RETENTION_POLICIES.map((policy) => (
                  <option key={policy} value={policy}>
                    {t(`settings.storage.retention.${policy}`)}
                  </option>
                ))}
              </NativeSelect>
            </Field>
          ) : null}
        </div>
        {props.footer}
        <RequestError error={save.error} />
        <div className="flex justify-end">
          <Button type="submit" variant="primary" disabled={invalid || Object.keys(patch).length === 0} loading={save.isPending}>
            {t("common.action.save")}
          </Button>
        </div>
      </form>
    </SettingsBlock>
  );
}

/**
 * Below the disk fields: what the data and cache directories hold (the data directory cap
 * leaves the cache directory out in both run modes), then how the two free-space settings
 * combine into the floor each volume keeps. Both run modes can move the cache directory to
 * another volume, so the floor is a per-volume one in both.
 */
function DiskExplainer() {
  const { t } = useTranslation();
  const directories = t("settings.storage.diskExplainer.directories");
  const effect = t("settings.storage.diskExplainer.effect");
  return (
    <div className={`mb-5 space-y-1 ${NOTE_TEXT_CLASS}`} data-testid="disk-explainer">
      <p>{directories}</p>
      <p>{`${t("settings.storage.diskExplainer.lowWater")}${effect}`}</p>
    </div>
  );
}

/**
 * The free-ratio default of earlier versions, when the media cache still had a size cap of its
 * own. Installations keep the value they saved, so the hint below offers to drop it; this is
 * a historical value to recognise, not a default.
 */
const LEGACY_LOW_WATER_FREE_RATIO = 0.2;
const LOW_WATER_HINT_KEY = "amber.settings.lowWaterRatioHint";

function lowWaterHintDismissed(): boolean {
  try {
    return localStorage.getItem(LOW_WATER_HINT_KEY) === "dismissed";
  } catch {
    return false;
  }
}

/**
 * Offers to drop the old free-ratio default: with an uncapped cache, a fifth of a large disk
 * kept free would stop caching long before the disk is anywhere near full. The saved value is
 * never changed without the click; "do not show again" is remembered by this browser.
 */
function LowWaterRatioHint({ settings }: { settings: InstanceSettingsDto }) {
  const { t } = useTranslation();
  const client = useApi();
  const queryClient = useQueryClient();
  const [dismissed, setDismissed] = useState(lowWaterHintDismissed);
  const apply = useMutation({
    mutationFn: () => client.patch("/api/instance-settings", instanceSettingsDtoSchema, { body: { lowWaterFreeRatio: 0 } }),
    onSuccess: (next) => queryClient.setQueryData(queryKeys.instanceSettings, next),
  });
  if (dismissed || settings.lowWaterFreeRatio !== LEGACY_LOW_WATER_FREE_RATIO || settings.envOverridden.includes("lowWaterFreeRatio")) {
    return null;
  }
  const gb = settings.lowWaterFreeGB;
  return (
    <Callout
      tone="info"
      className="mb-5"
      testId="low-water-hint"
      actions={
        <>
          <Button size="sm" loading={apply.isPending} data-testid="low-water-hint-apply" onClick={() => apply.mutate()}>
            {t("settings.storage.lowWaterHint.apply", { gb })}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            data-testid="low-water-hint-dismiss"
            onClick={() => {
              setDismissed(true);
              try {
                localStorage.setItem(LOW_WATER_HINT_KEY, "dismissed");
              } catch {
                // Private mode without storage: the hint stays away for this visit only.
              }
            }}
          >
            {t("settings.storage.lowWaterHint.dismiss")}
          </Button>
        </>
      }
    >
      <p>{t("settings.storage.lowWaterHint.text", { gb })}</p>
      <RequestError error={apply.error} />
    </Callout>
  );
}

/** Anchor of the covers block; links that ask the user to save covers first land here. */
const COVERS_ANCHOR = "covers";

/**
 * Saving the covers of existing platform Contents to this device, both run modes. Arriving
 * through `#covers` scrolls here once the status has arrived. A job keeps running when the user
 * leaves; coming back shows where it got to. An instance without the routes (not found) shows
 * nothing rather than an error.
 */
function CoverBackfillBlock() {
  const { t } = useTranslation();
  const location = useLocation();
  const anchor = useRef<HTMLDivElement>(null);
  const handled = useRef<string | undefined>(undefined);
  const status = useCoverBackfill();
  const action = useCoverBackfillAction();
  const loaded = status.data !== undefined;
  useEffect(() => {
    if (!loaded || location.hash !== `#${COVERS_ANCHOR}` || handled.current === location.key) return;
    handled.current = location.key;
    const block = anchor.current;
    // jsdom has no layout and therefore no scrollIntoView.
    if (block !== null && typeof block.scrollIntoView === "function") block.scrollIntoView({ block: "start" });
  }, [loaded, location.hash, location.key]);
  if (status.error instanceof ApiError && status.error.error.class === "not_found") {
    return null;
  }
  return (
    <div id={COVERS_ANCHOR} ref={anchor} className="scroll-mt-6" data-testid="cover-backfill">
      <SettingsBlock title={t("coverBackfill.title")}>
        {status.isPending ? <SkeletonRows /> : null}
        <RequestError error={status.error} />
        {status.data === undefined ? null : (
          <CoverBackfillBody status={status.data} pending={action.isPending ? action.variables : undefined} act={(next) => action.mutate(next)} />
        )}
        <RequestError error={action.error} />
      </SettingsBlock>
    </div>
  );
}

function failedCount(job: CoverBackfillJobDto): number {
  return Object.values(job.failed).reduce((sum, count) => sum + (count ?? 0), 0);
}

/**
 * What continuing a job that ended early takes up: a `stored` job goes on after its cursor, a
 * `retry` or `refresh` job takes up its own unprocessed items again.
 */
function continuation(job: CoverBackfillJobDto): CoverBackfillAction {
  if (job.mode === "stored") {
    return { kind: "start", request: { mode: "stored", ...(job.nextAfterId === undefined ? {} : { afterId: job.nextAfterId }) } };
  }
  return { kind: "start", request: { mode: job.mode, jobId: job.id } };
}

/** Items a job that ended early left: for a `stored` job, every candidate after its cursor. */
function leftOver(job: CoverBackfillJobDto): number {
  return job.mode === "stored" ? job.remaining : job.total - job.processed;
}

function CoverBackfillBody({ status, pending, act }: { status: CoverBackfillStatusDto; pending: CoverBackfillAction | undefined; act: (action: CoverBackfillAction) => void }) {
  const { t } = useTranslation();
  const refreshHintId = useId();
  const job = status.job;
  const busy = pending !== undefined;
  const loadingFor = (match: (action: CoverBackfillAction) => boolean): boolean => pending !== undefined && match(pending);
  if (job === undefined) {
    if (status.candidates === 0) {
      return (
        <p className={NOTE_TEXT_CLASS} data-testid="cover-backfill-none">
          {t("coverBackfill.none")}
        </p>
      );
    }
    return (
      <div className="flex flex-wrap items-end justify-between gap-3">
        <p className={`min-w-0 flex-1 basis-64 ${NOTE_TEXT_CLASS}`} data-testid="cover-backfill-intro">
          {t("coverBackfill.intro", { count: status.candidates })}
        </p>
        <Button variant="primary" size="sm" data-testid="cover-backfill-start" loading={busy} onClick={() => act({ kind: "start", request: { mode: "stored" } })}>
          {t("coverBackfill.start")}
        </Button>
      </div>
    );
  }

  const failed = failedCount(job);
  if (coverBackfillActive(job)) {
    const stopping = job.state === "stopping";
    const progress = t("coverBackfill.progress", { processed: job.processed, total: job.total });
    const percent = job.total === 0 ? 100 : Math.min(100, Math.round((job.processed / job.total) * 100));
    return (
      <div data-testid="cover-backfill-running">
        <div
          role="progressbar"
          aria-label={t("coverBackfill.title")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-valuetext={progress}
          className="h-1.5 overflow-hidden rounded-full bg-sunken"
        >
          <div className="h-full rounded-full bg-accent transition-[width] duration-300 ease-out" style={{ width: `${percent}%` }} />
        </div>
        <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-sm tabular-nums">
          <span data-testid="cover-backfill-progress">{progress}</span>
          <span className="text-muted" data-testid="cover-backfill-tally">
            {t("coverBackfill.tally", { saved: job.saved, failed })}
          </span>
        </div>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
          <p className={NOTE_TEXT_CLASS} aria-live="polite" data-testid="cover-backfill-note">
            {stopping ? t("coverBackfill.stopping") : t("coverBackfill.background")}
          </p>
          <Button size="sm" data-testid="cover-backfill-stop" disabled={stopping} loading={loadingFor((action) => action.kind === "cancel")} onClick={() => act({ kind: "cancel", jobId: job.id })}>
            {t("coverBackfill.stop")}
          </Button>
        </div>
      </div>
    );
  }

  const summary =
    job.state === "stopped"
      ? t("coverBackfill.stopped", { saved: job.saved, remaining: leftOver(job) })
      : job.state === "aborted_disk"
        ? t("coverBackfill.abortedDisk", { remaining: leftOver(job) })
        : t("coverBackfill.completed", { saved: job.saved, failed, skipped: job.skipped });
  const reasons = COVER_BACKFILL_FAILURE_REASONS.filter((reason) => (job.failed[reason] ?? 0) > 0);
  const endedEarly = job.state !== "completed";
  const showRefresh = job.state === "completed" && job.refreshable > 0;
  return (
    <div data-testid="cover-backfill-result" data-state={job.state}>
      <p className={`text-sm ${job.state === "aborted_disk" ? "text-danger" : ""}`} role="status" data-testid="cover-backfill-summary">
        {summary}
      </p>
      {reasons.length === 0 ? null : (
        <ul className={`mt-1.5 flex flex-wrap gap-x-4 gap-y-0.5 ${NOTE_TEXT_CLASS}`} data-testid="cover-backfill-reasons">
          {reasons.map((reason) => (
            <li key={reason} data-reason={reason}>
              {t("coverBackfill.reasonCount", { reason: t(`coverBackfill.reasons.${reason}`), count: job.failed[reason] ?? 0 })}
            </li>
          ))}
        </ul>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {endedEarly ? (
          <Button variant="primary" size="sm" data-testid="cover-backfill-resume" loading={loadingFor((action) => action.kind === "start")} disabled={busy} onClick={() => act(continuation(job))}>
            {t("coverBackfill.resume")}
          </Button>
        ) : null}
        {job.state === "completed" && job.retryable > 0 ? (
          <Button
            size="sm"
            data-testid="cover-backfill-retry"
            loading={loadingFor((action) => action.kind === "start" && action.request.mode === "retry")}
            disabled={busy}
            onClick={() => act({ kind: "start", request: { mode: "retry", jobId: job.id } })}
          >
            {t("coverBackfill.retry")}
          </Button>
        ) : null}
        {showRefresh ? (
          <Button
            size="sm"
            data-testid="cover-backfill-refresh"
            aria-describedby={refreshHintId}
            loading={loadingFor((action) => action.kind === "start" && action.request.mode === "refresh")}
            disabled={busy}
            onClick={() => act({ kind: "start", request: { mode: "refresh", jobId: job.id } })}
          >
            {t("coverBackfill.refresh", { count: job.refreshable })}
          </Button>
        ) : null}
        {job.state === "completed" && job.remaining > 0 ? (
          <Button
            size="sm"
            data-testid="cover-backfill-continue"
            loading={loadingFor((action) => action.kind === "start" && action.request.mode === "stored")}
            disabled={busy}
            onClick={() => act({ kind: "start", request: { mode: "stored", ...(job.nextAfterId === undefined ? {} : { afterId: job.nextAfterId }) } })}
          >
            {t("coverBackfill.continueRest", { count: job.remaining })}
          </Button>
        ) : null}
        {job.state === "stopped" ? null : (
          <Button size="sm" variant="ghost" className="ml-auto" data-testid="cover-backfill-done" loading={loadingFor((action) => action.kind === "remove")} disabled={busy} onClick={() => act({ kind: "remove", jobId: job.id })}>
            {t("coverBackfill.done")}
          </Button>
        )}
      </div>
      {showRefresh ? (
        <p id={refreshHintId} className={`mt-1.5 ${NOTE_TEXT_CLASS}`} data-testid="cover-backfill-refresh-hint">
          {t("coverBackfill.refreshHint")}
        </p>
      ) : null}
    </div>
  );
}

/** Whether a cache move still holds the location: copying, or clearing the old files afterwards. */
function cacheMigrating(location: CacheLocationDto | undefined): boolean {
  return location?.migration?.phase === "copying" || location?.migration?.phase === "cleanup_pending";
}

/**
 * The shell's folder commands refuse a cache location as `cache_dir:<reason>: <detail>`;
 * that becomes the same `invalid_request.cache_dir` error the sidecar sends,
 * with the reason's text. Anything else is shown as before.
 */
export function cacheDirFailure(error: unknown, t: TFunction): AppError {
  const text = typeof error === "string" ? error : error instanceof Error ? error.message : undefined;
  const reason = text === undefined ? undefined : /^cache_dir:([a-z_]+):/u.exec(text)?.[1];
  if (reason === undefined) {
    return appErrorOf(error);
  }
  return {
    class: "invalid_request",
    code: "invalid_request.cache_dir",
    retryDisposition: "never",
    userMessage: t(`cacheDirErrors.${isCacheDirReason(reason) ? reason : "unknown"}`),
    ...(isCacheDirReason(reason) ? { details: { reason } } : {}),
  };
}

/**
 * The cache line: what Amber cached, the free space left on its volume, and the free space
 * below which new caches stop, the larger of the absolute floor and the volume ratio. A
 * directory that is not there has no volume to describe.
 */
function cacheUsageText(data: CacheLocationDto, settings: InstanceSettingsDto | undefined, t: TFunction): string {
  const used = { used: formatBytes(data.usedBytes), count: data.fileCount };
  if (!data.available) return t("settings.storage.cache.usage", used);
  const free = formatBytes(data.freeBytes);
  if (settings === undefined) return t("settings.storage.cache.usageWithFree", { ...used, free });
  const floor = Math.max(settings.lowWaterFreeGB * BYTES_PER_GB, data.totalBytes * settings.lowWaterFreeRatio);
  return t("settings.storage.cache.usageWithFloor", { ...used, free, floor: formatBytes(floor) });
}

/**
 * Interrupted cache replacements the start-up recovery could not settle: the user keeps the
 * file now at the path or restores the displaced copy, after which the entry disappears.
 * Keeping deletes the displaced copy, so it asks first; with no file at the path there is
 * nothing to keep and only restoring is offered.
 */
function CacheHolds({ holds }: { holds: readonly CacheHoldDto[] }) {
  const { t } = useTranslation();
  const client = useApi();
  const queryClient = useQueryClient();
  const settle = useMutation({
    mutationFn: ({ assetId, action }: { assetId: string; action: "keep" | "restore" }) =>
      client.post(`/api/media/cache-location/holds/${encodeURIComponent(assetId)}/${action}`, z.undefined()),
    onSettled: () => queryClient.invalidateQueries({ queryKey: cacheLocationKey }),
  });
  const size = (bytes: number | undefined) => (bytes === undefined ? t("settings.storage.cache.holds.unknownSize") : formatBytes(bytes));
  return (
    <div className="mt-3 rounded-md border border-line p-3" data-testid="cache-holds">
      <p className="text-sm font-medium">{t("settings.storage.cache.holds.title")}</p>
      <p className={`mt-1 ${NOTE_TEXT_CLASS}`}>{t("settings.storage.cache.holds.intro")}</p>
      <ul className="mt-2 flex flex-col divide-y divide-line">
        {holds.map((hold) => (
          <li key={hold.assetId} className="flex flex-wrap items-center gap-2 py-2 text-sm" data-testid="cache-hold">
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium">{hold.title ?? hold.fileName}</span>
              <span className="block truncate font-mono text-xs text-muted">{hold.fileName}</span>
            </span>
            <span className="text-xs text-muted">
              {hold.currentSizeBytes === undefined
                ? t("settings.storage.cache.holds.currentMissing")
                : t("settings.storage.cache.holds.current", { size: formatBytes(hold.currentSizeBytes) })}
            </span>
            <span className="text-xs text-muted">{t("settings.storage.cache.holds.displaced", { size: size(hold.displacedSizeBytes) })}</span>
            {hold.currentSizeBytes === undefined ? null : (
              <ConfirmButton
                label={t("settings.storage.cache.holds.keep")}
                message={t("settings.storage.cache.holds.keepConfirm", { fileName: hold.fileName })}
                destructive
                confirmLabel={t("settings.storage.cache.holds.keep")}
                disabled={settle.isPending}
                testId={`cache-hold-keep-${hold.assetId}`}
                onConfirm={() => settle.mutate({ assetId: hold.assetId, action: "keep" })}
              />
            )}
            <Button
              size="sm"
              disabled={settle.isPending}
              data-testid={`cache-hold-restore-${hold.assetId}`}
              onClick={() => settle.mutate({ assetId: hold.assetId, action: "restore" })}
            >
              {t("settings.storage.cache.holds.restore")}
            </Button>
          </li>
        ))}
      </ul>
      <RequestError error={settle.error} />
    </div>
  );
}

/** Where the user moves the cache to: a picked folder, a folder typed on the server, or back to the data directory. */
type CacheTarget = { kind: "move"; picked: PickedFile } | { kind: "folder"; folder: string } | { kind: "default" };

/**
 * The cache directory of platform videos and audio, its usage and the pending replacements.
 * Only the desktop client opens, moves or resets it: choosing a folder or the default starts
 * the move at once; it copies every cached file, and while it runs the page polls and the
 * controls are locked. When it ends, the `localPath` of every Content the page may hold points
 * at the old root, so the Content queries are re-read. A browser cannot pick or open a folder
 * on the server, so server mode has no 「打开文件夹」 and its 「更改位置」 asks for the folder's
 * path instead of opening the shell's dialog.
 */
function CacheLocationBlock({ desktop }: { desktop: boolean }) {
  const { t } = useTranslation();
  const client = useApi();
  const queryClient = useQueryClient();
  const location = useQuery({
    queryKey: cacheLocationKey,
    queryFn: () => client.get("/api/media/cache-location", cacheLocationDtoSchema),
    refetchInterval: (query) => (cacheMigrating(query.state.data) ? CACHE_MIGRATION_REFRESH_MS : false),
  });
  const data = location.data;
  // Only for the free-space floor in the usage line; without it the line just leaves the floor out.
  const instance = useInstanceSettings();
  const busy = cacheMigrating(data);
  const wasBusy = useRef(false);
  useEffect(() => {
    if (wasBusy.current && !busy) {
      void queryClient.invalidateQueries({ queryKey: ["content"] });
    }
    wasBusy.current = busy;
  }, [busy, queryClient]);
  const open = useMutation({ mutationFn: (path: string) => openFolder(path) });
  const change = useMutation({
    mutationFn: async (next: CacheTarget) => {
      // The shell creates the directory and admits it to the asset scope only for the folder the user picked.
      if (next.kind === "move") await allowCacheDir(next.picked.grant);
      const body: CacheLocationPut =
        next.kind === "move" ? { path: next.picked.path, grant: next.picked.grant } : next.kind === "folder" ? { folder: next.folder } : { useDefault: true };
      return client.put("/api/media/cache-location", cacheLocationDtoSchema, { body });
    },
    onSuccess: (next) => {
      queryClient.setQueryData(cacheLocationKey, next);
      // An unavailable source switches at once without a copy; the cached paths changed all the same.
      if (!cacheMigrating(next)) void queryClient.invalidateQueries({ queryKey: ["content"] });
    },
  });
  const choose = useMutation({
    mutationFn: pickCacheDir,
    onSuccess: (picked) => {
      if (picked !== null) change.mutate({ kind: "move", picked });
    },
  });
  const [askingFolder, setAskingFolder] = useState(false);
  const locked = busy || choose.isPending || change.isPending;
  // While the server folder dialog is open it shows the refusal itself.
  const failure = choose.error ?? open.error ?? (askingFolder ? null : change.error);
  return (
    <SettingsBlock title={t("settings.storage.cache.title")} intro={desktop ? t("settings.storage.cache.intro") : t("settings.storage.cache.introServer")}>
      {location.isPending ? <Loading /> : null}
      <RequestError error={location.error} />
      {data === undefined ? null : (
        <div data-testid="cache-location">
          <p className="text-xs text-muted">{t("settings.storage.cache.location")}</p>
          <p className="mb-2 font-mono text-sm break-all" data-testid="cache-path">
            {data.path}
          </p>
          <p className="text-sm" data-testid="cache-usage">
            {cacheUsageText(data, instance.data, t)}
          </p>
          {data.available ? null : (
            <Callout tone="error" className="mt-2" title={t("settings.storage.cache.unavailable")} testId="cache-unavailable">
              {desktop ? t("settings.storage.cache.unavailableHint") : t("settings.storage.cache.unavailableHintServer")}
            </Callout>
          )}
          {data.holds.length === 0 ? null : <CacheHolds holds={data.holds} />}
          {data.migration?.phase === "copying" ? (
            <p className="mt-2 text-sm" role="status" data-testid="cache-progress">
              {t("settings.storage.cache.copying", {
                copied: formatBytes(data.migration.copiedBytes),
                total: formatBytes(data.migration.totalBytes),
                count: data.migration.fileCount,
              })}
            </p>
          ) : null}
          {data.migration?.phase === "cleanup_pending" ? (
            <p className="mt-2 text-sm" role="status" data-testid="cache-progress">
              {t("settings.storage.cache.cleanupPending")}
            </p>
          ) : null}
          {data.migration?.phase === "failed" ? (
            <div className="mt-2" data-testid="cache-failed">
              <p className="mb-1 text-sm">{t("settings.storage.cache.failed")}</p>
              <ErrorView error={data.migration.error} />
            </div>
          ) : null}
          <div className="mt-3 flex flex-wrap gap-2">
            {desktop ? (
              <Button size="sm" disabled={!data.available || locked || open.isPending} onClick={() => open.mutate(data.path)}>
                {t("settings.storage.cache.openFolder")}
              </Button>
            ) : null}
            <Button
              size="sm"
              disabled={locked}
              onClick={() => {
                if (desktop) {
                  choose.mutate();
                } else {
                  change.reset();
                  setAskingFolder(true);
                }
              }}
              data-testid="cache-change"
            >
              {t("settings.storage.cache.change")}
            </Button>
            {data.isDefault ? null : (
              <Button size="sm" disabled={locked} onClick={() => change.mutate({ kind: "default" })} data-testid="cache-restore-default">
                {t("settings.storage.cache.restoreDefault")}
              </Button>
            )}
          </div>
        </div>
      )}
      {failure === null ? null : (
        <div className="mt-2">
          <ErrorView error={cacheDirFailure(failure, t)} />
        </div>
      )}
      {askingFolder ? (
        <ServerFolderDialog
          pending={change.isPending}
          error={change.error}
          onCancel={() => setAskingFolder(false)}
          onSubmit={(folder) => change.mutate({ kind: "folder", folder }, { onSuccess: () => setAskingFolder(false) })}
        />
      ) : null}
    </SettingsBlock>
  );
}

/** Server mode's 「更改位置」: the folder on the server, typed as an absolute path; the server checks it. */
function ServerFolderDialog(props: { pending: boolean; error: Error | null; onCancel: () => void; onSubmit: (folder: string) => void }) {
  const { t } = useTranslation();
  const [folder, setFolder] = useState("");
  const value = folder.trim();
  const submit = () => {
    if (value !== "" && !props.pending) props.onSubmit(value);
  };
  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) props.onCancel();
      }}
      title={t("settings.storage.cache.changeServer.title")}
      description={t("settings.storage.cache.changeServer.intro")}
      testId="cache-folder-dialog"
      footer={
        <>
          <Button onClick={props.onCancel}>{t("common.action.cancel")}</Button>
          <Button variant="primary" disabled={value === "" || props.pending} onClick={submit} data-testid="cache-folder-submit">
            {t("settings.storage.cache.change")}
          </Button>
        </>
      }
    >
      <Field label={t("settings.storage.cache.changeServer.folder")} htmlFor="cache-folder">
        <TextInput
          id="cache-folder"
          className="w-full font-mono"
          placeholder={t("settings.storage.cache.changeServer.placeholder")}
          value={folder}
          spellCheck={false}
          autoComplete="off"
          invalid={props.error !== null}
          onChange={(event) => setFolder(event.target.value)}
          onEnter={submit}
          data-testid="cache-folder-input"
        />
      </Field>
      {props.error === null ? null : (
        <div className="mt-2">
          <ErrorView error={cacheDirFailure(props.error, t)} />
        </div>
      )}
    </Modal>
  );
}

/**
 * Burn products in the data directory. The desktop client saves one elsewhere through the shell
 * and then deletes the copy; a browser cannot tell whether a download finished, so server mode
 * downloads through a plain link and keeps the product until the user deletes it.
 */
function BurnOutputsBlock({ desktop }: { desktop: boolean }) {
  const { t, i18n } = useTranslation();
  const client = useApi();
  const queryClient = useQueryClient();
  const outputs = useBurnOutputs(true);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const refresh = () => queryClient.invalidateQueries({ queryKey: burnOutputsKey });
  const save = useMutation({
    mutationFn: (input: { assetId: string; title: string; mimeType: string }) => saveBurnProduct(client, input.assetId, burnFileName(input.title, input.mimeType)),
    onMutate: () => setNotice(undefined),
    onSuccess: async (saved) => {
      setNotice(saved === null ? undefined : t("settings.storage.burnOutputs.saved", { path: saved.savedPath }));
      await refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (assetId: string) => deleteBurnProduct(client, assetId),
    onMutate: () => setNotice(undefined),
    onSuccess: refresh,
  });
  useAutoDismiss(notice, () => setNotice(undefined));
  const items = outputs.data ?? [];
  return (
    <SettingsBlock
      title={desktop ? t("settings.storage.burnOutputs.title") : t("settings.storage.burnOutputs.titleServer")}
      intro={desktop ? t("settings.storage.burnOutputs.intro") : t("settings.storage.burnOutputs.introServer")}
    >
      {outputs.isPending ? <SkeletonRows count={2} rowHeight={28} /> : null}
      <RequestError error={outputs.error} />
      {outputs.data !== undefined && items.length === 0 ? (
        <InlineNote>{desktop ? t("settings.storage.burnOutputs.empty") : t("settings.storage.burnOutputs.emptyServer")}</InlineNote>
      ) : null}
      {items.length === 0 ? null : (
        <ul className="flex flex-col divide-y divide-line" data-testid="burn-outputs">
          {items.map((item) => {
            const title = item.title ?? t("settings.storage.burnOutputs.untitled");
            const format = burnOutputFormat(item.mimeType);
            return (
              <li key={item.assetId} className="flex flex-wrap items-center gap-2 py-2 text-sm" data-testid="burn-output">
                <span className="min-w-0 flex-1 truncate font-medium">{title}</span>
                {format === undefined ? null : (
                  <span className="rounded border border-line px-1 text-xs text-muted" data-testid="burn-output-format">
                    {t(`settings.storage.burnOutputs.format.${format}`)}
                  </span>
                )}
                <span className="text-xs text-muted">{formatBytes(item.sizeBytes)}</span>
                <span className="text-xs text-muted">{formatDateTime(item.createdAt, i18n.language)}</span>
                {desktop ? (
                  <Button size="sm" disabled={save.isPending || remove.isPending} onClick={() => save.mutate({ assetId: item.assetId, title, mimeType: item.mimeType })}>
                    {t("settings.storage.burnOutputs.saveAs")}
                  </Button>
                ) : (
                  // A plain link: the browser saves the file itself, outside the page.
                  <a
                    href={client.url(`/api/media/${encodeURIComponent(item.assetId)}/download`)}
                    download={burnFileName(title, item.mimeType)}
                    className={buttonClass("secondary", "sm")}
                    data-testid="burn-output-download"
                  >
                    {t("settings.storage.burnOutputs.download")}
                  </a>
                )}
                <ConfirmButton
                  label={t("common.action.delete")}
                  destructive
                  confirmLabel={t("common.action.delete")}
                  disabled={save.isPending || remove.isPending}
                  message={t("settings.storage.burnOutputs.deleteConfirm", { title })}
                  onConfirm={() => remove.mutate(item.assetId)}
                />
              </li>
            );
          })}
        </ul>
      )}
      {notice === undefined ? null : (
        <p className="mt-2 flex items-center gap-2 text-note text-ok" role="status" data-testid="burn-output-saved">
          <span className="min-w-0 break-all">{notice}</span>
          <Tooltip content={t("common.action.close")}>
            <button type="button" className="shrink-0 rounded p-0.5 text-muted hover:bg-sunken" aria-label={t("common.action.close")} onClick={() => setNotice(undefined)}>
              <X size={12} aria-hidden="true" />
            </button>
          </Tooltip>
        </p>
      )}
      {save.error === null ? null : (
        <div className="mt-2">
          <ErrorView error={appErrorOf(save.error)} />
        </div>
      )}
      <RequestError error={remove.error} />
    </SettingsBlock>
  );
}
