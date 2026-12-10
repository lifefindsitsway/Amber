import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import Fastify, { type FastifyInstance } from "fastify";
import type { RunMode } from "../shared/enums.ts";
import { createLogger, httpLoggerOptions } from "./adapters/logger/index.ts";
import type { AdminService } from "./application/admin.ts";
import type { UpdateCheckService } from "./application/update-check.ts";
import type { AsrProfileService } from "./application/asr-profile.ts";
import type { AuthService } from "./application/auth.ts";
import type { CacheHoldService } from "./application/cache-holds.ts";
import type { CacheRootService } from "./application/cache-root.ts";
import type { ChapterService } from "./application/chapters.ts";
import type { ExportService } from "./application/export.ts";
import type { HighlightService } from "./application/highlights.ts";
import type { TranslationService } from "./application/translations.ts";
import type { TranslationDraftService } from "./application/translation-drafts.ts";
import type { ChatService } from "./application/chat.ts";
import type { CollectionService } from "./application/collections.ts";
import type { ClientMediaTaskService } from "./application/client-media-tasks.ts";
import type { ContentCoverService } from "./application/content-covers.ts";
import type { CoverBackfillService } from "./application/cover-backfill.ts";
import type { ContentDescriptionService } from "./application/content-description.ts";
import type { ContentService } from "./application/contents.ts";
import type { DerivedTaskService } from "./application/derived-tasks.ts";
import type { ImportContentService } from "./application/import-content.ts";
import type { InstanceSettingsService } from "./application/instance-settings.ts";
import type { LocalImportService } from "./application/local-import.ts";
import type { SubtitleImportService } from "./application/subtitle-import.ts";
import type { MediaAssetService } from "./application/media-assets.ts";
import type { NoteService } from "./application/notes.ts";
import type { FigureService } from "./application/figures.ts";
import type { DanmakuService } from "./application/danmaku.ts";
import type { ContentStreamService } from "./application/content-stream.ts";
import type { ContentPackExportService } from "./application/content-pack-export.ts";
import type { ContentPackImportService } from "./application/content-pack-import.ts";
import type { SpeakerService } from "./application/speakers.ts";
import type { PlatformAccountService } from "./application/platform-accounts.ts";
import type { PlatformHostLoginService } from "./application/platform-host-login.ts";
import type { PlatformQrLoginService } from "./application/platform-qr-login.ts";
import type { RelinkService } from "./application/relink.ts";
import type { BackupExportService } from "./application/backup-export.ts";
import type { RestoreReadinessService } from "./application/restore-readiness.ts";
import { installMaintenanceGuard, type Maintenance } from "./api/maintenance.ts";
import { registerBackupRoutes } from "./api/routes/backup.ts";
import type { OtherModelService } from "./application/other-models.ts";
import type { ProviderService } from "./application/providers.ts";
import type { RetranscribeService } from "./application/retranscribe.ts";
import type { SearchService } from "./application/search.ts";
import type { SettingsService } from "./application/settings.ts";
import type { SummaryService } from "./application/summaries.ts";
import type { SummaryTemplateService } from "./application/summary-templates.ts";
import type { PromptService } from "./application/prompts.ts";
import type { TaskService } from "./application/tasks.ts";
import type { TerminologyService } from "./application/terminology.ts";
import type { TranscriptService } from "./application/transcripts.ts";
import type { TrashService } from "./application/trash.ts";
import type { UsageAnalyticsService } from "./application/usage-analytics.ts";
import type { UsageService } from "./application/usage.ts";
import type { WebSearchService } from "./application/web-search.ts";
import { installAuthentication } from "./api/auth.ts";
import { ClientIpResolver } from "./api/client-ip.ts";
import { LoginRateLimiter } from "./api/login-rate-limit.ts";
import { sessionIdOfRequest, setSessionCookie } from "./api/session-cookie.ts";
import { registerAuthRoutes } from "./api/routes/auth.ts";
import { registerSetupRoutes } from "./api/routes/setup.ts";
import { installErrorHandling } from "./api/errors.ts";
import { installSecurityHeaders, registerWebHosting, spaFallback } from "./api/web-hosting.ts";
import { isPublicDeployment } from "./deployment.ts";
import { registerAdminRoutes } from "./api/routes/admin.ts";
import { registerAsrProfileRoutes } from "./api/routes/asr-profiles.ts";
import { registerChapterRoutes } from "./api/routes/chapters.ts";
import { registerExportRoutes } from "./api/routes/export.ts";
import { registerFontRoutes, type BundledReaderFonts, type BundledSubtitleFont } from "./api/routes/fonts.ts";
import { registerHighlightRoutes } from "./api/routes/highlights.ts";
import { registerTranslationRoutes } from "./api/routes/translations.ts";
import { registerChatRoutes } from "./api/routes/chat.ts";
import { registerBurnRoutes, registerCacheMediaRoutes, registerLocalMediaRoutes } from "./api/routes/client-media.ts";
import { registerCollectionRoutes } from "./api/routes/collections.ts";
import { registerContentTrashRoutes } from "./api/routes/content-trash.ts";
import { registerContentRoutes, registerLocalFileRoute, registerUploadRoute } from "./api/routes/contents.ts";
import { registerSubtitleRoutes } from "./api/routes/subtitles.ts";
import { registerInstanceSettingsRoutes } from "./api/routes/instance-settings.ts";
import { registerMediaDeleteRoute, registerMediaDownloadRoutes, registerMediaPlaybackRoutes } from "./api/routes/media.ts";
import { registerNoteRoutes } from "./api/routes/notes.ts";
import { registerFigureRoutes } from "./api/routes/figures.ts";
import { registerDanmakuRoutes } from "./api/routes/danmaku.ts";
import { registerContentStreamRoutes, streamTicketPrincipal } from "./api/routes/content-stream.ts";
import { registerContentPackRoutes } from "./api/routes/content-packs.ts";
import { registerCoverBackfillRoutes } from "./api/routes/covers.ts";
import { registerSpeakerRoutes } from "./api/routes/speakers.ts";
import { registerOtherModelRoutes } from "./api/routes/other-models.ts";
import { registerPlatformAccountRoutes } from "./api/routes/platform-accounts.ts";
import { registerProviderRoutes } from "./api/routes/providers.ts";
import { registerSearchRoutes } from "./api/routes/search.ts";
import { registerSettingsRoutes } from "./api/routes/settings.ts";
import { registerSummaryRoutes } from "./api/routes/summaries.ts";
import { registerSummaryTemplateRoutes } from "./api/routes/summary-templates.ts";
import { registerPromptRoutes } from "./api/routes/prompts.ts";
import { registerSystemRoutes, registerUpdateCheckRoute } from "./api/routes/system.ts";
import { registerTaskRoutes } from "./api/routes/tasks.ts";
import { registerTerminologyRoutes } from "./api/routes/terminology.ts";
import { registerTranscriptRoutes } from "./api/routes/transcripts.ts";
import { registerTrashRoutes } from "./api/routes/trash.ts";
import { registerUsageRoutes } from "./api/routes/usage.ts";
import { registerWebSearchRoutes } from "./api/routes/web-search.ts";
import { registerNetworkRoutes } from "./api/routes/network.ts";
import type { NetworkStatusReader } from "./ports/network-route.ts";
import type { TaskEventBus } from "./pipeline/events.ts";
import type { AuthAdapter } from "./ports/auth-adapter.ts";
import type { Logger } from "./ports/logger.ts";

export interface AppLogOptions {
  level: string;
  /** Structured JSON lines; stderr for the sidecar, whose stdout carries only READY. */
  destination: { write(line: string): void };
}

/**
 * Server-mode login and request security: sessions and CSRF checks. Without it the
 * `[server]` auth and setup routes are not registered and no CSRF checks run.
 */
export interface ServerAuthDeps {
  service: AuthService;
  /** `AMBER_PUBLIC_ORIGIN`: Origin / Referer must match it exactly. */
  publicOrigin: string;
  /** `AMBER_TRUSTED_PROXY_CIDRS`: peers whose rightmost `X-Forwarded-For` hop is believed. */
  trustedProxyCidrs?: readonly string[];
  /** In-process login throttling; a fresh one by default. */
  loginLimiter?: LoginRateLimiter;
}

export interface AppDeps {
  /** `[server]` routes exist only in server mode and `[client]` routes only in local mode. */
  mode: RunMode;
  /** The proxy configuration and the outcome of the last proxied request, for the network status line. */
  network?: NetworkStatusReader;
  auth: AuthAdapter;
  /** Server mode: sessions, login, setup and CSRF. */
  serverAuth?: ServerAuthDeps;
  /** `/api/admin/*`; only credential reset exists in local mode. */
  admin?: AdminService;
  /** Server mode: the built SPA, served with deep-link fallback and without authentication. */
  webRoot?: string;
  bus: TaskEventBus;
  tasks: TaskService;
  instanceSettings: InstanceSettingsService;
  /** Per-user preferences, `/api/settings`. */
  settings?: SettingsService;
  /** Link import and inspect exist only when a platform-aware import service is composed in. */
  importContent?: ImportContentService;
  contents?: ContentService;
  /** Reading a platform Content's description on request, `/api/contents/:id/description/fetch`. */
  contentDescription?: ContentDescriptionService;
  /** Local cover copies: `/api/contents/:id/cover`, its fetch, and `/api/trash/:id/cover`. */
  covers?: ContentCoverService;
  /** Saving the covers of existing Contents on request: `/api/covers/backfill*`. */
  coverBackfill?: CoverBackfillService;
  /** The content trash: `DELETE /api/contents/:id` and `/api/trash*`. */
  trash?: TrashService;
  platformAccounts?: PlatformAccountService;
  /** Server mode only: QR code login. */
  platformQrLogin?: PlatformQrLoginService;
  /**
   * Server mode, only while the host-browser switch is in effect: the official login page in
   * the host's browser, and reading the host's browser profile for administrators.
   */
  platformHostLogin?: PlatformHostLoginService;
  asrProfiles?: AsrProfileService;
  providers?: ProviderService;
  /** The register of models Amber does not call, `/api/other-models*`. */
  otherModels?: OtherModelService;
  terminology?: TerminologyService;
  usage?: UsageService;
  /** The usage analyses, `/api/usage/summary` and its siblings; needs `usage`. */
  usageAnalytics?: UsageAnalyticsService;
  retranscribe?: RetranscribeService;
  transcripts?: TranscriptService;
  chapters?: ChapterService;
  highlights?: HighlightService;
  translations?: TranslationService;
  /** Hand edits of translations, `/api/contents/:id/translations/:language/draft*`. */
  translationDrafts?: TranslationDraftService;
  /** Synchronous file export of Contents and Collections. */
  exports?: ExportService;
  /** The bundled subtitle font, `GET /api/fonts/subtitle` (both modes). */
  subtitleFont?: BundledSubtitleFont;
  /** The other bundled reading fonts, `GET /api/fonts/reader/:face` (both modes, beside the subtitle font). */
  readerFonts?: BundledReaderFonts;
  summaryTemplates?: SummaryTemplateService;
  /** The customizable system prompts (both modes). */
  prompts?: PromptService;
  summaries?: SummaryService;
  collections?: CollectionService;
  search?: SearchService;
  chat?: ChatService;
  /** The caller's web search service, `/api/web-search*`. */
  webSearch?: WebSearchService;
  /** Notes on transcript text. */
  notes?: NoteService;
  /** Figures of the reading view (captured frames, uploaded and pasted images). */
  figures?: FigureService;
  /** Danmaku snapshots of platform videos. */
  danmaku?: DanmakuService;
  /** Online play of relayed platform streams. */
  contentStream?: ContentStreamService;
  /** Content pack export and import. */
  contentPacks?: { exports: ContentPackExportService; imports: ContentPackImportService };
  /** Speaker identities of a Content and their photos. */
  speakers?: SpeakerService;
  /** "Proofread again", "regenerate chapters", "recompute highlights" and "translate". */
  derivedTasks?: DerivedTaskService;
  /** Upload [server] or local-file [client] import. */
  localImport?: LocalImportService;
  /** Subtitle previews before an import; the local-file preview exists only in local mode. */
  subtitleImport?: SubtitleImportService;
  media?: MediaAssetService;
  /** The cache-media Tasks (both modes) and the burn Tasks. */
  clientMedia?: ClientMediaTaskService;
  /** Local mode: relinking a moved local file. */
  relink?: RelinkService;
  /** The video cache location (both modes); moving it is local mode only. */
  cacheRoot?: CacheRootService;
  /** Interrupted cache replacements waiting for the user. */
  cacheHolds?: CacheHoldService;
  /** Local mode: the maintenance state before an update install and the activity summary. */
  maintenance?: Maintenance;
  /** Server mode: the administrator's check of the release feed, `GET /api/system/update-check`. */
  updateCheck?: UpdateCheckService;
  /** Backup export (both modes) and, in local mode, restore readiness. */
  backup?: { backupExport: BackupExportService; restoreReadiness: RestoreReadinessService };
  version: string;
  log: AppLogOptions | false;
  /** The only browser origin allowed by CORS (the desktop WebView in local mode). */
  corsOrigin?: string;
  /** Additional routes registered after the API routes. */
  extraRoutes?: (app: FastifyInstance) => void;
}

/** One explicitly registered route; framework-generated HEAD twins of GET routes are left out. */
export interface RegisteredRoute {
  method: string;
  url: string;
}

export interface BuiltApp {
  app: FastifyInstance;
  /** Every explicitly registered route, so tests can reconcile them against the API route list. */
  routes: readonly RegisteredRoute[];
  /** The Logger port over the app's redacting logger, for the rest of the composition. */
  logger: Logger;
}

/**
 * The HTTP application: authentication before routing, runtime validation, the uniform
 * `{ error: AppError }` body, and the `/api` routes, the only business entry point. It holds
 * no state of its own; services are injected by the composition root.
 */
export async function buildApp(deps: AppDeps): Promise<BuiltApp> {
  const app = Fastify({
    logger: deps.log === false ? false : httpLoggerOptions(deps.log),
    // Open SSE streams must not keep a closing server alive.
    forceCloseConnections: true,
  });
  const logger = createLogger(app.log);
  const routes = recordRoutes(app);
  // JSON endpoints accept JSON only: a simple text/plain body is a cross-site form vector.
  app.removeContentTypeParser("text/plain");
  if (deps.corsOrigin !== undefined) {
    await app.register(cors, {
      origin: deps.corsOrigin,
      credentials: false,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
      allowedHeaders: ["Authorization", "Content-Type", "Idempotency-Key"],
      // Export responses name their file; the WebView reads it like a browser download would.
      exposedHeaders: ["Content-Disposition"],
    });
  }
  if (deps.mode === "server") {
    // Before authentication, so rejections carry the headers too.
    installSecurityHeaders(app, { hsts: deps.serverAuth !== undefined && isPublicDeployment(deps.serverAuth.publicOrigin) });
  }
  const serverAuth = deps.mode === "server" ? deps.serverAuth : undefined;
  if (serverAuth !== undefined) {
    // Unsigned: the session id is an opaque random value checked against the database.
    await app.register(cookie);
  }
  installAuthentication(
    app,
    deps.auth,
    serverAuth === undefined
      ? { mode: "local", ...(deps.contentStream === undefined ? {} : { ticketPrincipal: streamTicketPrincipal(deps.contentStream) }) }
      : {
          mode: "server",
          publicOrigin: serverAuth.publicOrigin,
          renewCookie: (request, reply, renewedUntil) => {
            const sessionId = sessionIdOfRequest(request);
            if (sessionId !== undefined) {
              setSessionCookie(reply, sessionId, renewedUntil);
            }
          },
        },
  );
  // `[client]` only; after authentication, so a refused caller still learns nothing.
  const maintenance = deps.mode === "local" ? deps.maintenance : undefined;
  if (maintenance !== undefined) {
    installMaintenanceGuard(app, maintenance);
  }
  const webRoot = deps.mode === "server" ? deps.webRoot : undefined;
  installErrorHandling(app, logger, webRoot === undefined ? {} : { notFoundFallback: spaFallback });

  registerSystemRoutes(app, {
    version: deps.version,
    mode: deps.mode,
    ...(serverAuth === undefined ? {} : { describe: (principal) => serverAuth.service.me(principal) }),
    ...(maintenance === undefined ? {} : { maintenance }),
  });
  if (deps.mode === "server" && deps.updateCheck !== undefined) {
    registerUpdateCheckRoute(app, { updateCheck: deps.updateCheck });
  }
  registerAuthRoutes(app, {
    mode: deps.mode,
    ...(serverAuth === undefined
      ? {}
      : {
          server: {
            auth: serverAuth.service,
            limiter: serverAuth.loginLimiter ?? new LoginRateLimiter(),
            clientIp: new ClientIpResolver(serverAuth.trustedProxyCidrs),
          },
        }),
  });
  if (serverAuth !== undefined) {
    registerSetupRoutes(app, { auth: serverAuth.service });
  }
  registerTaskRoutes(app, { tasks: deps.tasks, bus: deps.bus });
  registerInstanceSettingsRoutes(app, { instanceSettings: deps.instanceSettings });
  if (deps.settings !== undefined) {
    registerSettingsRoutes(app, { settings: deps.settings });
  }
  registerContentRoutes(app, {
    ...(deps.importContent === undefined ? {} : { importContent: deps.importContent }),
    ...(deps.contents === undefined ? {} : { contents: deps.contents }),
    ...(deps.trash === undefined ? {} : { trash: deps.trash }),
    ...(deps.retranscribe === undefined ? {} : { retranscribe: deps.retranscribe }),
    ...(deps.contentDescription === undefined ? {} : { contentDescription: deps.contentDescription }),
    ...(deps.covers === undefined ? {} : { covers: deps.covers }),
  });
  registerTranscriptRoutes(app, {
    ...(deps.transcripts === undefined ? {} : { transcripts: deps.transcripts }),
    ...(deps.derivedTasks === undefined ? {} : { derivedTasks: deps.derivedTasks }),
  });
  registerChapterRoutes(app, {
    ...(deps.chapters === undefined ? {} : { chapters: deps.chapters }),
    ...(deps.derivedTasks === undefined ? {} : { derivedTasks: deps.derivedTasks }),
  });
  registerHighlightRoutes(app, {
    ...(deps.highlights === undefined ? {} : { highlights: deps.highlights }),
    ...(deps.derivedTasks === undefined ? {} : { derivedTasks: deps.derivedTasks }),
  });
  registerTranslationRoutes(app, {
    ...(deps.translations === undefined ? {} : { translations: deps.translations }),
    ...(deps.translationDrafts === undefined ? {} : { translationDrafts: deps.translationDrafts }),
    ...(deps.derivedTasks === undefined ? {} : { derivedTasks: deps.derivedTasks }),
  });
  if (deps.trash !== undefined) {
    registerTrashRoutes(app, { trash: deps.trash, ...(deps.covers === undefined ? {} : { covers: deps.covers }) });
    registerContentTrashRoutes(app, { trash: deps.trash });
  }
  if (deps.exports !== undefined) {
    registerExportRoutes(app, { exports: deps.exports });
  }
  if (deps.subtitleFont !== undefined) {
    registerFontRoutes(app, { font: deps.subtitleFont, ...(deps.readerFonts === undefined ? {} : { readerFonts: deps.readerFonts }) });
  }
  if (deps.summaryTemplates !== undefined) {
    registerSummaryTemplateRoutes(app, { summaryTemplates: deps.summaryTemplates });
  }
  if (deps.prompts !== undefined) {
    registerPromptRoutes(app, { prompts: deps.prompts });
  }
  if (deps.summaries !== undefined) {
    registerSummaryRoutes(app, { summaries: deps.summaries });
  }
  if (deps.collections !== undefined) {
    registerCollectionRoutes(app, { collections: deps.collections, ...(deps.trash === undefined ? {} : { trash: deps.trash }) });
  }
  if (deps.search !== undefined) {
    registerSearchRoutes(app, { search: deps.search });
  }
  if (deps.chat !== undefined) {
    registerChatRoutes(app, { chat: deps.chat });
  }
  if (deps.webSearch !== undefined) {
    registerWebSearchRoutes(app, { webSearch: deps.webSearch });
  }
  if (deps.network !== undefined) {
    registerNetworkRoutes(app, { network: deps.network, mode: deps.mode });
  }
  if (deps.notes !== undefined) {
    registerNoteRoutes(app, { notes: deps.notes });
  }
  // Multipart bodies: the server-mode media upload and, in both modes, the figure upload.
  if ((deps.localImport !== undefined && deps.mode === "server") || deps.figures !== undefined) {
    // Size limits are enforced per part by each route itself.
    await app.register(multipart, { throwFileSizeLimit: false });
  }
  if (deps.figures !== undefined) {
    registerFigureRoutes(app, { figures: deps.figures });
  }
  if (deps.danmaku !== undefined) {
    registerDanmakuRoutes(app, { danmaku: deps.danmaku });
  }
  if (deps.contentStream !== undefined) {
    registerContentStreamRoutes(app, { contentStream: deps.contentStream });
  }
  if (deps.coverBackfill !== undefined) {
    registerCoverBackfillRoutes(app, { coverBackfill: deps.coverBackfill });
  }
  if (deps.contentPacks !== undefined) {
    registerContentPackRoutes(app, { mode: deps.mode, ...deps.contentPacks });
  }
  if (deps.speakers !== undefined) {
    registerSpeakerRoutes(app, { speakers: deps.speakers });
  }
  if (deps.asrProfiles !== undefined) {
    registerAsrProfileRoutes(app, { asrProfiles: deps.asrProfiles });
  }
  if (deps.providers !== undefined) {
    registerProviderRoutes(app, { providers: deps.providers });
  }
  if (deps.otherModels !== undefined) {
    registerOtherModelRoutes(app, { otherModels: deps.otherModels });
  }
  if (deps.terminology !== undefined) {
    registerTerminologyRoutes(app, { terminology: deps.terminology });
  }
  if (deps.usage !== undefined) {
    registerUsageRoutes(app, { usage: deps.usage, ...(deps.usageAnalytics === undefined ? {} : { analytics: deps.usageAnalytics }) });
  }
  if (deps.platformAccounts !== undefined) {
    registerPlatformAccountRoutes(app, {
      platformAccounts: deps.platformAccounts,
      mode: deps.mode,
      ...(deps.platformQrLogin === undefined ? {} : { qrLogin: deps.platformQrLogin }),
      ...(deps.platformHostLogin === undefined ? {} : { hostLogin: deps.platformHostLogin }),
    });
  }
  if (deps.localImport !== undefined) {
    if (deps.mode === "server") {
      registerUploadRoute(app, { localImport: deps.localImport });
    } else {
      registerLocalFileRoute(app, { localImport: deps.localImport });
    }
  }
  if (deps.subtitleImport !== undefined) {
    registerSubtitleRoutes(app, { subtitleImport: deps.subtitleImport, local: deps.mode === "local" });
  }
  if (deps.media !== undefined) {
    if (deps.mode === "server") {
      registerMediaPlaybackRoutes(app, { media: deps.media });
      registerMediaDownloadRoutes(app, { media: deps.media });
    }
    registerMediaDeleteRoute(app, { media: deps.media });
    if (deps.clientMedia !== undefined && deps.cacheRoot !== undefined && deps.cacheHolds !== undefined) {
      registerCacheMediaRoutes(app, { clientMedia: deps.clientMedia, cacheRoot: deps.cacheRoot, cacheHolds: deps.cacheHolds });
    }
    if (deps.clientMedia !== undefined) {
      registerBurnRoutes(app, { clientMedia: deps.clientMedia, media: deps.media });
    }
    if (deps.mode === "local" && deps.relink !== undefined) {
      registerLocalMediaRoutes(app, { media: deps.media, relink: deps.relink });
    }
  }
  if (deps.admin !== undefined) {
    registerAdminRoutes(app, { admin: deps.admin, mode: deps.mode });
  }
  if (deps.backup !== undefined) {
    registerBackupRoutes(app, { mode: deps.mode, ...deps.backup });
  }
  deps.extraRoutes?.(app);
  if (webRoot !== undefined) {
    await registerWebHosting(app, { root: webRoot });
  }
  return { app, logger, routes };
}

/**
 * Records routes as they are added. Fastify adds a HEAD twin right after each GET route that
 * does not opt out of it; such a twin is not an endpoint of its own and is skipped.
 */
function recordRoutes(app: FastifyInstance): RegisteredRoute[] {
  const routes: RegisteredRoute[] = [];
  const headTwins = new Set<string>();
  app.addHook("onRoute", (route) => {
    for (const method of Array.isArray(route.method) ? route.method : [route.method]) {
      if (method === "HEAD" && headTwins.delete(route.url)) {
        continue;
      }
      if (method === "GET" && route.exposeHeadRoute !== false) {
        headTwins.add(route.url);
      }
      routes.push({ method, url: route.url });
    }
  });
  return routes;
}
