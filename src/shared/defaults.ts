/**
 * Named defaults: the thresholds, counts, capacities, timeouts, budgets and default keys
 * Amber is tuned by. This file is their only definition: code elsewhere imports the name
 * and never restates the number, so changing a value means changing it here and nowhere
 * else.
 */

/** Last cue end / media duration below this marks platform subtitles `invalid`. */
export const SUBTITLE_COVERAGE_MIN = 0.9;
/** Last cue end / media duration above this means subtitles do not match the media. */
export const SUBTITLE_COVERAGE_MAX = 1.05;
/** Maximum share of music-only or empty cues before subtitles are `invalid`. */
export const MUSIC_LINE_RATIO_MAX = 0.5;

/** Sentences per proofreading chunk; one chunk is one WorkUnit. */
export const PROOFREAD_CHUNK_SENTENCES = 150;
/** Read-only context sentences before and after each proofreading chunk. */
export const PROOFREAD_CONTEXT_SENTENCES = 10;
/** Proofreading ranges one chunk may split into, the chunk itself included. */
export const PROOFREAD_SPLIT_MAX_UNITS_PER_ROOT = 31;
/** Proofreading ranges a whole stage run may add by splitting, chunks not counted. */
export const PROOFREAD_SPLIT_MAX_EXTRA_UNITS = 64;

/** Upper bound on key terms passed to ASR. */
export const ASR_KEYTERMS_MAX = 1000;
/** Lower bound of the HTTP timeout for whole-file ASR submission, in minutes. */
export const ASR_HTTP_TIMEOUT_MIN = 30;
/** First wait before asking an asynchronous ASR job for its state, in milliseconds. */
export const ASR_POLL_INTERVAL_MS = 5000;
/** Longest wait between two state queries of one ASR job, in milliseconds. */
export const ASR_POLL_INTERVAL_MAX_MS = 30000;
/** Safety bound on waiting for one asynchronous ASR job, in hours. */
export const ASR_JOB_MAX_WAIT_HOURS = 24;
/** Upper bound on an ASR job's result file read into memory, in megabytes. */
export const ASR_RESULT_MAX_MB = 64;
/** Length of the generated sound an ASR model test transcribes, in milliseconds. */
export const ASR_TEST_AUDIO_MS = 2000;
/** How long an ASR model test waits for its result, in milliseconds; below common proxy timeouts. */
export const ASR_TEST_TIMEOUT_MS = 45000;
/** Wait between state queries of an ASR model test's job, in milliseconds. */
export const ASR_TEST_POLL_INTERVAL_MS = 2000;

/** Invalid citation ratio above which one citation repair is attempted. */
export const CITATION_INVALID_RATIO_MAX = 0.05;
/** Citation markers kept from one run of adjacent markers in a summary. */
export const CITATION_RUN_MAX = 2;
/** Default AI highlight score threshold (0–100). */
export const HIGHLIGHT_THRESHOLD_DEFAULT = 80;
/**
 * Most AI highlights kept under the builtin highlight prompt that states this number in its
 * text; a custom prompt or an older builtin version is not capped.
 */
export const HIGHLIGHT_COUNT_MAX = 10;
/**
 * Most AI chapters kept under the builtin chapter prompt that states this number in its
 * text; platform chapters, a custom prompt and an older builtin version are not capped.
 */
export const CHAPTER_COUNT_MAX = 7;
/** Lectures per group in collection rollup. */
export const COLLECTION_PARTIAL_SIZE = 5;

/** Lines per translation batch; one batch is one WorkUnit. */
export const TRANSLATE_BATCH_LINES = 40;

/** Tolerance for "nearest startMs" when jumping to the same sentence across revisions. */
export const SEEK_MATCH_TOLERANCE_MS = 3000;

/** Recent turns kept verbatim by the chat context policy. */
export const CHAT_RECENT_TURNS = 6;
/** Share of the context window that "full text" chat mode may occupy. */
export const CONTEXT_SAFETY_RATIO = 0.7;

/** Queries up to this many characters use the short-query fallback. */
export const SEARCH_SHORT_QUERY_MAX_CHARS = 2;
/** Result cap for the short-query fallback. */
export const SEARCH_SHORT_QUERY_LIMIT = 200;

/** Total size cap of the data directory excluding the media cache directory, in GB. */
export const MAX_DATA_GB = 30;
/** New tasks pause when free space drops below this, in GB. */
export const LOW_WATER_FREE_GB = 10;
/** New tasks pause when the free-space ratio drops below this; 0 leaves only the absolute floor. */
export const LOW_WATER_FREE_RATIO = 0;
/** Per-file upload cap, in GB. */
export const MAX_UPLOAD_GB = 10;
/** Default retention policy for `managed_upload` assets. */
export const UPLOAD_RETENTION_DEFAULT = "keep";
/** Maximum items imported at once from a collection or playlist. */
export const IMPORT_BATCH_MAX = 50;

/** Tasks processed at once, shared by every task kind; also the capacity of the managed heavy-job governor. */
export const CONCURRENCY_PIPELINE = 2;
/** Highest settable `CONCURRENCY_PIPELINE`. */
export const CONCURRENCY_PIPELINE_MAX = 5;

/** Initial window of an LLM lane (one per profile × model): requests it lets in flight before any feedback. */
export const LLM_WINDOW_INITIAL = 3;
/** Rate-limit / overload cooldown base without `retry-after`: limit round n waits `BASE × 3^(n−1)`. */
export const LLM_COOLDOWN_BASE_MS = 5000;
/** Cap of a locally computed cooldown; never applied to the upstream's `retry-after`. */
export const LLM_COOLDOWN_MAX_MS = 120000;
/** Highest random extension of a locally computed cooldown, as a share of it. */
export const LLM_COOLDOWN_JITTER = 0.5;

/** Automatic retries for `safe` and `policy` failures. */
export const RETRY_MAX = 3;
/** Backoff base: attempt n waits `RETRY_BASE_MS × 2^(n−1)`. */
export const RETRY_BASE_MS = 2000;

/** Login attempts per minute, keyed by IP and username. */
export const LOGIN_RATE_PER_MIN = 5;
/** Sliding session lifetime, in days. */
export const SESSION_SLIDING_DAYS = 30;
/** Minimum password length. */
export const PASSWORD_MIN_LEN = 12;
/** Absolute session lifetime from sign-in, in days: renewals never extend a session past it. */
export const SESSION_ABSOLUTE_MAX_DAYS = 90;
/** Password hashes or verifications running at once; each one is CPU and memory heavy. */
export const PASSWORD_HASH_CONCURRENCY = 2;
/** Password hashes or verifications waiting for a slot; more are refused with a retry hint. */
export const PASSWORD_HASH_QUEUE_MAX = 8;
/** Login rate-limit records kept at once; when full and none have expired, new sources are refused. */
export const LOGIN_BUCKETS_MAX = 4096;
/** Lifetime of the one-time server setup token, in minutes. */
export const SETUP_TOKEN_TTL_MIN = 30;

/** Maximum entries in one TerminologySet. */
export const TERMINOLOGY_MAX_ENTRIES = 1000;
/** Maximum characters of a single term. */
export const TERMINOLOGY_TERM_MAX_CHARS = 50;
/** Maximum characters of a custom summary template prompt. */
export const PROMPT_CUSTOM_MAX_CHARS = 8000;

/** Time to wait for the sidecar READY line. */
export const SIDECAR_READY_TIMEOUT_MS = 15000;
/** Automatic sidecar restarts after crashes. */
export const SIDECAR_RESTART_MAX = 3;
/** Grace period after asking the sidecar to exit before its process tree is killed. */
export const SIDECAR_SHUTDOWN_GRACE_MS = 5000;

/** Items shown for the expanded current collection in the sidebar. */
export const SIDEBAR_COLLECTION_ITEMS = 10;
/** Items shown under "recent" in the sidebar. */
export const SIDEBAR_RECENT_ITEMS = 10;
/** Rows per page of a list page until the user picks another size. */
export const LIST_PAGE_SIZE_DEFAULT = 10;
/** Finished Tasks the task panel's history loads per page. */
export const TASK_HISTORY_PAGE_SIZE = 20;
/** Most Task ids one "remove from history" request may carry. */
export const TASK_HISTORY_HIDE_MAX = 100;

/** Series the usage trend chart and the per-model view colour individually; the rest merge into "other". */
export const USAGE_CHART_SERIES_MAX = 6;
/** Longest time range, in days, that may be bucketed by the hour. */
export const USAGE_GRANULARITY_HOUR_MAX_DAYS = 7;
/** Longest time range, in days, that may be bucketed by the day. */
export const USAGE_GRANULARITY_DAY_MAX_DAYS = 400;
/** Longest time range, in years, that may be bucketed by the week; bucketing by the month has no limit. */
export const USAGE_GRANULARITY_WEEK_MAX_YEARS = 5;

/** Below this width the right pane collapses into a drawer, in px. */
export const BREAKPOINT_DRAWER_PX = 1100;
/** Below this width the layout switches to single-pane tabs, in px. */
export const BREAKPOINT_SINGLE_PX = 768;

/** Default "new summary" shortcut; page takeover verified in Firefox and WebView2. */
export const SHORTCUT_NEW_SUMMARY_DEFAULT = "Ctrl+Shift+O";
/** Default Omnibox shortcut. */
export const SHORTCUT_OMNIBOX_DEFAULT = "Ctrl+K";

/** SQLite lock wait in ms; equal to the better-sqlite3 default, declared explicitly. */
export const SQLITE_BUSY_TIMEOUT_MS = 5000;
/** Interval of SSE comment-line heartbeats so reverse proxies do not drop idle streams. */
export const SSE_HEARTBEAT_MS = 15000;
/** Default and maximum `limit` for paginated lists and segment pages. */
export const API_PAGE_SIZE_DEFAULT = 100;
export const API_PAGE_SIZE_MAX = 1000;
/** Most ids one `GET /contents?ids=` may name: the three content-side search groups at their limit. */
export const CONTENT_LIST_IDS_MAX = 60;
/** Default listening port in server mode. */
export const SERVER_PORT_DEFAULT = 3000;

/** Coverage within `[SUBTITLE_COVERAGE_MIN, MIN + MARGIN)` is `suspicious` rather than `valid`. */
export const SUBTITLE_SUSPICIOUS_MARGIN = 0.05;
/** Largest gap allowed between adjacent platform cues before the track is `suspicious`. */
export const SUBTITLE_GAP_MAX_MS = 120000;

/** Character budget of the rolling `carry` summary. */
export const ROLLUP_CARRY_BUDGET_CHARS = 1500;
/** Character budget of a chat compaction body. */
export const CHAT_COMPACTION_BUDGET_CHARS = 1500;
/** FTS hits taken in retrieval mode, and neighbouring segments attached to each hit. */
export const CHAT_RETRIEVAL_HITS_MAX = 20;
export const CHAT_RETRIEVAL_NEIGHBOR_SEGMENTS = 2;
/** A question about a speaker whose turns do not all fit: time buckets sampled (one turn each) and sentences kept per turn. */
export const CHAT_SPEAKER_SAMPLE_TURNS = 6;
export const CHAT_SPEAKER_SAMPLE_SENTENCES = 8;
/** Conservative token estimate: characters per token for non-CJK text, tokens per CJK character. */
export const TOKEN_ESTIMATE_CHARS_PER_TOKEN = 4;
export const TOKEN_ESTIMATE_TOKENS_PER_CJK_CHAR = 1.5;

/** Login backoff after the rate limit: `Retry-After = BASE × 2^(n−1)`, capped. */
export const LOGIN_BACKOFF_BASE_MS = 2000;
export const LOGIN_BACKOFF_MAX_MS = 300000;
/** argon2id parameters (OWASP minimum recommendation: 19 MiB, 2 iterations, parallelism 1). */
export const ARGON2_MEMORY_KIB = 19456;
export const ARGON2_ITERATIONS = 2;
export const ARGON2_PARALLELISM = 1;

/** `H` in the yt-dlp format expression used when caching platform video. */
export const CACHE_MEDIA_MAX_HEIGHT = 1080;
/** Longest stem (without extension) of a cached media file name, in code points. */
export const CACHE_FILE_NAME_MAX_CHARS = 100;
/** Bitrate of audio caches transcoded to MP3, in kbit/s. */
export const CACHE_AUDIO_MP3_KBPS = 128;
/** Quiet time after the cache dialog's file name changes before it checks the request again. */
export const CACHE_INSPECT_DEBOUNCE_MS = 400;
/** How long a cache check (`inspectionId`) can still be submitted. */
export const CACHE_INSPECTION_TTL_MS = 600000;
/** Cache checks the server keeps at once; the oldest goes first. */
export const CACHE_INSPECTION_MAX_ENTRIES = 64;
/** Polling interval of the QR login status endpoint. */
export const QR_POLL_INTERVAL_MS = 2000;
/** How often the storage page re-reads a cache move in progress. */
export const CACHE_MIGRATION_REFRESH_MS = 1000;

/** Timeout of ffprobe / magic-number probing. */
export const MEDIA_PROBE_TIMEOUT_MS = 60000;
/** Leading bytes read for MIME sniffing. */
export const MEDIA_SNIFF_BYTES = 8192;
/** Upper bound of subtitle and cookie text imports, in bytes (20 MiB). */
export const SUBTITLE_IMPORT_MAX_BYTES = 20971520;
/** Occurrences a leading "Name:" needs in an imported SRT before it is preselected as a speaker. */
export const SUBTITLE_SPEAKER_PREFIX_MIN = 2;
/** Share of SRT cues with exactly two lines from which the second line is suggested to be a translation. */
export const SUBTITLE_BILINGUAL_LINE_RATIO = 0.8;
/** Base64 characters carried by each restore-data comment event of a styled ASS download. */
export const SUBTITLE_ASS_DATA_CHUNK = 1000;
/** Maximum length of `MediaAsset.displayName`. */
export const DISPLAY_NAME_MAX_CHARS = 255;

/** Timeout of the synchronous platform metadata fetch done by import / inspect, and of one fetch of a video's description (counted from queueing). */
export const PLATFORM_METADATA_TIMEOUT_MS = 30000;
/** yt-dlp `--socket-timeout`, in seconds. */
export const YTDLP_SOCKET_TIMEOUT_S = 30;
/** Code points of a platform video description kept; a longer one is cut at the last whole grapheme within it. */
export const CONTENT_DESCRIPTION_MAX_CHARS = 10000;
/** Maximum hops when expanding a platform short link. */
export const SHORTLINK_MAX_HOPS = 3;
/** Bytes of a platform web page Amber reads itself (share pages, short-link hops); a larger body fails the read. */
export const PLATFORM_PAGE_MAX_BYTES = 4194304;
/** Bytes of a platform JSON response Amber reads itself; a larger body fails the read. */
export const PLATFORM_JSON_MAX_BYTES = 4194304;
/** Code points kept of a title or platform chapter title read from Xiaohongshu or Douyin, cut at a grapheme boundary. */
export const PLATFORM_TITLE_MAX_CHARS = 200;
/** How long metadata read by an import check stays in memory for the paste check, the import and the source stage. */
export const PLATFORM_DETAIL_REUSE_MS = 600000;
/** Entries of reused platform metadata kept at once; the oldest is dropped first. */
export const PLATFORM_DETAIL_REUSE_MAX = 256;
/** A platform media download that receives nothing for this long is stopped. */
export const PLATFORM_DOWNLOAD_STALL_TIMEOUT_MS = 30000;
/** Resumptions within one platform media download (only on a strong ETag). */
export const PLATFORM_DOWNLOAD_RESUME_MAX = 3;
/** Opening the platform accounts page re-checks a stored login last checked longer ago than this. */
export const PLATFORM_LOGIN_RECHECK_MS = 86400000;
/** Lifetime of the process-wide Douyin visitor session before it is rebuilt. */
export const DOUYIN_VISITOR_TTL_MS = 3600000;
/** After Douyin refuses the request signature even with a fresh visitor session, no request goes to it for this long. */
export const DOUYIN_BLOCK_COOLDOWN_MS = 600000;
/** The new-item form checks a pasted link once typing has paused this long. */
export const IMPORT_CHECK_DEBOUNCE_MS = 400;
/** The new-item form quietly gives up a link check that has not answered within this long. */
export const IMPORT_CHECK_QUIET_MS = 8000;
/** Total time to download and process one cover image. */
export const COVER_FETCH_TIMEOUT_MS = 20000;
/** Bytes of a platform cover image downloaded at most. */
export const COVER_DOWNLOAD_MAX_BYTES = 10485760;
/** Longest edge of a stored cover copy. */
export const COVER_LONG_EDGE_MAX_PX = 1280;
/** Bytes of a stored cover copy (WebP); quality steps down like a figure's to fit. */
export const COVER_IMAGE_MAX_BYTES = 524288;
/** Local cover images the interface requests at once. */
export const COVER_LOAD_CONCURRENCY = 6;
/** How long the interface keeps a loaded cover image cached. */
export const COVER_CACHE_GC_MS = 600000;
/** How long the new-item form keeps a successful link check, keyed by the signed-in user and the link. */
export const IMPORT_CHECK_CACHE_MS = 60000;
/** Cover downloads (download and processing) running at once across the instance. */
export const COVER_FETCH_CONCURRENCY = 4;
/** Cover downloads running at once for one user; a manual fetch that finds none free answers busy at once. */
export const COVER_FETCH_USER_CONCURRENCY = 2;
/** Manual cover fetches one user may start per minute. */
export const COVER_FETCH_USER_PER_MIN = 30;
/** Re-reads of platform metadata for an expired cover link one user may start per minute, manual and backfill together. */
export const COVER_REFRESH_USER_PER_MIN = 6;
/** Gap between two items of a cover backfill job that only download. */
export const COVER_BACKFILL_INTERVAL_MS = 1000;
/** Items one cover backfill job takes at most; also the failed ids it keeps. */
export const COVER_BACKFILL_MAX_ITEMS = 5000;
/** How often the storage settings poll a running cover backfill job. */
export const COVER_BACKFILL_POLL_MS = 1000;
/** Upper bound of a portrait or square video's player height, as a share of the visible height of the middle column. */
export const PLAYER_PORTRAIT_MAX_VIEWPORT_RATIO = 0.6;
/** Video aspect ratios the local player remembers. */
export const PLAYER_RATIO_MEMORY_MAX = 100;
/** How often the desktop shell reads the Windows system proxy. */
export const SYSTEM_PROXY_POLL_MS = 2000;
/** Longest system proxy message line the sidecar reads from stdin. */
export const SYSTEM_PROXY_MESSAGE_MAX_BYTES = 16384;
/** System proxy bypass entries handed to the sidecar at most; the rest are dropped. */
export const SYSTEM_PROXY_BYPASS_MAX_ENTRIES = 512;
/** How often the sidebar re-reads the network status while the page is visible, in local mode. */
export const NETWORK_STATUS_REFRESH_MS = 5000;
/**
 * The same in server mode: the sidebar stays open in every tab of every user, and the proxy
 * configuration there comes from the environment and rarely changes, so it is read less often.
 */
export const NETWORK_STATUS_REFRESH_SERVER_MS = 30000;

/**
 * Longest wait from handing the encoded request to outbound HTTP until the model first
 * produces something (non-empty answer text or reasoning), response headers included.
 * Heartbeats, empty deltas and metadata events do not count; a non-streaming request
 * counts once the whole answer has arrived. On expiry the request is aborted and
 * classified by the send boundary.
 */
export const LLM_FIRST_OUTPUT_TIMEOUT_MS = 300000;
/**
 * Once the model produces, the longest upstream wait between two outputs before the call
 * counts as `outcome_unknown`. Heartbeats do not reset it; time spent by the consumer on
 * delivered text is not counted.
 */
export const LLM_STREAM_IDLE_TIMEOUT_MS = 60000;
/** Timeout of one "test connection" request. */
export const LLM_PROBE_TIMEOUT_MS = 20000;
/**
 * Output cap of "test connection" requests (`max_tokens`, `max_completion_tokens` or
 * `max_output_tokens`). Reasoning counts against it on models that think by default.
 */
export const LLM_PROBE_MAX_OUTPUT_TOKENS = 1024;
/**
 * Entries kept of "this endpoint wants `max_completion_tokens` instead of `max_tokens`", keyed
 * by profile, protocol, Base URL and model; the oldest goes first.
 */
export const LLM_TOKEN_PARAM_CACHE_MAX = 256;
/** `maxOutputTokens` default for protocols that require it when no capability declares one. */
export const LLM_MAX_OUTPUT_TOKENS_DEFAULT = 8192;

/** Audio-assisted proofreading falls back to text for a chunk whose audio exceeds this, in MB. */
export const PROOFREAD_AUDIO_MAX_MB = 12;
/** Candidate sentences offered per invalid alias during citation repair. */
export const CITATION_REPAIR_CANDIDATES = 20;
/** Search results per group. */
export const SEARCH_GROUP_LIMIT = 20;
/** Floor of recent chat turns carried when compaction still overflows the budget. */
export const CHAT_RECENT_TURNS_MIN = 2;
/** Upper bound of one chat question; longer input is a client error. */
export const CHAT_MESSAGE_MAX_CHARS = 8000;
/** Characters of a chat thread's title, taken from the first line of its first question. */
export const CHAT_THREAD_TITLE_MAX_CHARS = 40;
/** Message ids one "delete turns" request may carry. */
export const CHAT_DELETE_TURNS_MAX = 100;
/** Recent user questions the web search planner sees besides the current one. */
export const CHAT_SEARCH_PLAN_TURNS = 2;
/** Web search queries sent for one answer at most. */
export const WEB_SEARCH_QUERIES_MAX = 3;
/** Characters of one web search query; longer ones are cut. */
export const WEB_SEARCH_QUERY_MAX_CHARS = 200;
/** Results requested per web search query. */
export const WEB_SEARCH_RESULTS_PER_QUERY = 5;
/** Web sources handed to the model for one answer at most, after de-duplication. */
export const WEB_SEARCH_SOURCES_MAX = 8;
/** Characters kept of a web source's title and excerpt. */
export const WEB_SEARCH_TITLE_MAX_CHARS = 200;
export const WEB_SEARCH_SNIPPET_MAX_CHARS = 600;
/** Timeout of one web search request. */
export const WEB_SEARCH_TIMEOUT_MS = 15000;
/** Bytes read of one web search response at most; a larger one is abandoned. */
export const WEB_SEARCH_RESPONSE_MAX_BYTES = 1000000;
/** Estimated tokens of the web material at most; half of the remaining room bounds it too. */
export const WEB_SEARCH_CONTEXT_MAX_TOKENS = 4000;
/** Fallback for revisions without paragraph marks: a pause between sentences that starts a new reading paragraph. */
export const PARAGRAPH_GAP_MS = 2000;
/**
 * Fallback for revisions without paragraph marks: a readability soft cap, not a
 * semantic boundary. Past it the paragraph ends at the next sentence end; at twice the cap it
 * ends before the next sentence. A segment is never split.
 */
export const PARAGRAPH_MAX_CHARS = 200;
/** Filler words the editor offers to remove from a Chinese transcript, space-separated, in display order. */
export const TRANSCRIPT_FILLER_WORDS_ZH = "嗯 呃 额 啊 呢 吧 嘛 呀 哦 哈";
/** Batch edits (replace all, delete selected, filler cleanup) the editor can undo. */
export const DRAFT_BATCH_UNDO_DEPTH = 20;

/** Whether "identify speakers" starts on in the transcription settings. */
export const ASR_DIARIZATION_DEFAULT = true;
/** Most speakers one Content may hold; not below the largest speaker count a provider accepts. */
export const SPEAKERS_PER_CONTENT_MAX = 128;
/** Longest speaker name, in grapheme clusters. */
export const SPEAKER_NAME_MAX_GRAPHEMES = 40;
/** Number of speaker colors; a speaker's `colorIndex` picks one. */
export const SPEAKER_PALETTE_SIZE = 8;
/** Side of a speaker photo after the client crops it, in px. */
export const SPEAKER_AVATAR_PX = 256;
/** Largest width and height of a speaker photo the server accepts, read from the image header. */
export const SPEAKER_AVATAR_MAX_PX = 512;
/** Size cap of one speaker photo (256 KiB). */
export const SPEAKER_AVATAR_MAX_BYTES = 262144;
/** Most speaker suggestions returned at once. */
export const SPEAKER_SUGGESTIONS_MAX = 8;
/** Share of a sentence's time one source speaker must cover for the sentence to be matched without review. */
export const SPEAKER_ALIGN_MIN_SHARE = 0.7;
/** Below this share of sentences overlapping the source at all, the two timelines probably disagree. */
export const SPEAKER_ALIGN_MIN_COVERAGE = 0.6;
/** Shortest half a sentence split in the editor may leave. */
export const SPEAKER_SPLIT_MIN_MS = 300;
/** Speakers of the editor's panel group "not used in this draft" shown before it folds. */
export const SPEAKER_PANEL_UNUSED_VISIBLE = 6;
/** Fewest grapheme clusters of a question's text that may be taken for a speaker's name. */
export const SPEAKER_MENTION_MIN_GRAPHEMES = 2;
/** Clips per speaker the review panel offers for listening. */
export const SPEAKER_REVIEW_SAMPLES_PER_SPEAKER = 5;
/** A comparison transcription needs this many times the primary's speaker count left of the per-Content speaker cap. */
export const SPEAKER_COMPARISON_ROOM_FACTOR = 2;
/** Largest gap between the ends of two transcripts that are still compared speaker by speaker. */
export const SPEAKER_COMPARE_DURATION_TOLERANCE_MS = 10000;
/** Smallest body font size of the reading view, in px. */
export const READER_FONT_SIZE_MIN = 12;
/** Largest body font size of the reading view, in px. */
export const READER_FONT_SIZE_MAX = 32;
/** Body font size the reading view starts with, in px. */
export const READER_FONT_SIZE_DEFAULT = 16;
/** Line heights the reading view offers, space-separated, in display order. */
export const READER_LINE_HEIGHTS = "1.5 1.6 1.7 1.8 2.0";
/** Line height the reading view starts with; one of `READER_LINE_HEIGHTS`. */
export const READER_LINE_HEIGHT_DEFAULT = 1.7;
/** Smallest space between the reading view's edges and its text, on either side, in px. */
export const READER_MARGIN_MIN = 16;
/** Largest space between the reading view's edges and its text, on either side, in px. */
export const READER_MARGIN_MAX = 200;
/** Step of the reading view's side margin control, in px. */
export const READER_MARGIN_STEP = 4;
/** Side margin the reading view starts with, in px: from here up the floating jump buttons stay clear of the text. */
export const READER_MARGIN_DEFAULT = 44;
/** Share of the reading area's height, from its top, where "locate the playing sentence" puts the sentence's first line. */
export const READER_LOCATE_VIEWPORT_RATIO = 0.3;
/** How long the sentence "locate the playing sentence" arrived at keeps fading its highlight, in ms. */
export const READER_LOCATE_PULSE_MS = 900;
/** Longest name of a reading font the user types in, in characters. */
export const READER_FONT_NAME_MAX_CHARS = 64;

/** Default shortcut of the shortcut help sheet. */
export const SHORTCUT_HELP_DEFAULT = "Ctrl+/";
/** Default theme. */
export const THEME_DEFAULT = "light";
/** Default UI and output language. */
export const UI_LANGUAGE_DEFAULT = "zh-CN";
/** Default browser for the client's `--cookies-from-browser`. */
export const PLATFORM_COOKIE_BROWSER_DEFAULT = "firefox";
/** Skip step of the local player, in seconds. */
export const PLAYER_SKIP_SECONDS = 10;
/** Volume step of the local player's Up / Down keys; volume runs from 0 to 1. */
export const PLAYER_VOLUME_STEP = 0.1;
/** Idle time after which the local player hides its controls while playing. */
export const PLAYER_CONTROLS_IDLE_MS = 3000;
/** SSE reconnect backoff: base and cap. */
export const SSE_RECONNECT_BASE_MS = 1000;
export const SSE_RECONNECT_MAX_MS = 30000;

/** Throttle of `Session.lastSeenAt` writes, in minutes. */
export const SESSION_TOUCH_INTERVAL_MIN = 5;
/** Length cap of one note's comment, in characters. */
export const NOTE_COMMENT_MAX_CHARS = 2000;
/** Most sentences one note may span. */
export const NOTE_SPAN_MAX_SEGMENTS = 20;
/** Most notes one Content may hold. */
export const NOTES_PER_CONTENT_MAX = 500;
/** Days a Content stays in the trash; after that it is purged and can no longer be restored. */
export const TRASH_RETENTION_DAYS = 30;
/** Retry backoff of pending file deletions and deferred trash purges: base and cap. */
export const TRASH_RETRY_BASE_MS = 60000;
export const TRASH_RETRY_MAX_MS = 21600000;
/** Expired trash entries purged per sweep batch. */
export const TRASH_SWEEP_BATCH = 200;
/** Maximum redirect hops followed by the outbound HTTP client. */
export const OUTBOUND_MAX_REDIRECTS = 5;
/** Default lifetime of a QR login attempt when the platform gives no expiry. */
export const QR_ATTEMPT_TTL_MS = 180000;
/** Longest wait of one host-browser login attempt; it then ends as expired and the browser is closed. */
export const HOST_BROWSER_LOGIN_TTL_MS = 600000;
/** How often the server reads the host-browser profile's cookie store; also the client's status polling interval. */
export const HOST_BROWSER_LOGIN_POLL_MS = 2000;
/** Minimum interval between asking the platform whether a host-browser login is real (`checkCredential`). */
export const HOST_BROWSER_LOGIN_CHECK_INTERVAL_MS = 10000;
/** A host browser that exits within this time of launching counts as failed to launch. */
export const HOST_BROWSER_LAUNCH_GRACE_MS = 3000;
/** Wait after SIGTERM to the host browser's process group before SIGKILL. */
export const HOST_BROWSER_TERMINATE_GRACE_MS = 5000;
/** Seek accuracy tolerance of the local player. */
export const PLAYER_SEEK_TOLERANCE_MS = 500;
/** A playback position earlier than this is not remembered. */
export const PLAYBACK_RESUME_MIN_MS = 30000;
/** Reaching this close to the end counts as watched: the remembered position is dropped. */
export const PLAYBACK_RESUME_END_MARGIN_MS = 30000;
/** Interval at which the playing position is saved. */
export const PLAYBACK_RESUME_SAVE_MS = 5000;
/** Remembered positions kept per user in this browser, least recently used dropped first. */
export const PLAYBACK_RESUME_MAX_ENTRIES = 200;
/** How long the "resumed at" notice stays before fading. */
export const PLAYBACK_RESUME_NOTICE_MS = 6000;
/** Space a video cache download reserves on the cache volume, as a multiple of its estimated size (separate streams plus the merge). */
export const CACHE_DOWNLOAD_PEAK_FACTOR = 2;
/** Per-volume reservation of a cache download whose size or duration is unknown, in GB. */
export const CACHE_UNKNOWN_SIZE_RESERVE_GB = 2;
/** How often a running cache download re-reads the free space of both volumes. */
export const CACHE_DISK_CHECK_INTERVAL_MS = 5000;
/** A streamed upload that receives nothing for this long is stopped and its partial file removed. */
export const UPLOAD_STALL_TIMEOUT_MS = 60000;
/** Highest video tier an online (relayed) stream may play; higher ones are left for caching. */
export const ONLINE_STREAM_MAX_HEIGHT = 1080;
/** Longest wait for resolving and probing a relayed stream when its play session is created. */
export const STREAM_RESOLVE_TIMEOUT_MS = 20000;
/** A relayed-stream play session with no request for this long is dropped. */
export const STREAM_SESSION_IDLE_MS = 1800000;
/** Longest life of one relayed-stream play session; the player then opens a new one. */
export const STREAM_SESSION_MAX_MS = 43200000;
/** Relayed-stream play sessions kept at once on this instance. */
export const STREAM_SESSIONS_MAX = 32;
/** Upstream connections of relayed streams open at once on this instance, resolving included. */
export const STREAM_CONNECTIONS_MAX = 8;
/** Upstream connections one relayed-stream play session may hold at once. */
export const STREAM_PLAY_CONNECTIONS_MAX = 4;
/** A relayed-stream response whose reader takes nothing for this long is closed. */
export const STREAM_IDLE_CLOSE_MS = 120000;
/** Lifetime of a local file grant issued by the desktop shell. */
export const FILE_GRANT_TTL_MS = 300000;
/**
 * Subtitle appearance defaults. Lengths are 1080p picture pixels, the unit
 * of ASS at `PlayResY: 1080`; colours are `#RRGGBB`.
 */
export const SUBTITLE_ORIGINAL_FONT_SIZE = 48;
export const SUBTITLE_TRANSLATION_FONT_SIZE = 44;
export const SUBTITLE_ORIGINAL_COLOR = "#FFFFFF";
export const SUBTITLE_TRANSLATION_COLOR = "#FFFF00";
export const SUBTITLE_OUTLINE_COLOR = "#000000";
export const SUBTITLE_OUTLINE_WIDTH = 2;
export const SUBTITLE_BACKGROUND_COLOR = "#000000";
export const SUBTITLE_BACKGROUND_OPACITY_PCT = 50;
export const SUBTITLE_BACKGROUND_PADDING = 12;
/** Default subtitle anchor, in basis points of the picture width / height; the anchor is the block's bottom edge. */
export const SUBTITLE_PLACEMENT_X_BP = 5000;
export const SUBTITLE_PLACEMENT_Y_BP = 9200;
/** Bounds of the subtitle style fields. */
export const SUBTITLE_FONT_SIZE_MIN = 16;
export const SUBTITLE_FONT_SIZE_MAX = 120;
export const SUBTITLE_OUTLINE_WIDTH_MAX = 8;
export const SUBTITLE_BACKGROUND_PADDING_MAX = 40;
/** Widest a subtitle block may be, as a share of the picture width (ASS `MarginL/R` follow from it). */
export const SUBTITLE_WRAP_RATIO = 0.8;
/** CSS `font-size` per ASS `Fontsize` with the bundled font: libass sizes a font by ascender + descender. */
export const SUBTITLE_ASS_EM_RATIO = 0.6906;
/** Share of the ASS wrap width a pre-broken styled line may fill: the slack absorbs kerning and estimation error, so libass never wraps it again. */
export const SUBTITLE_BREAK_SLACK = 0.98;
/** A dragged block whose top / bottom edge lies within this many basis points of the picture edge anchors there. */
export const SUBTITLE_EDGE_ZONE_BP = 3333;
/** Arrow-key steps of the subtitle editor, in basis points: plain and with Shift. */
export const SUBTITLE_NUDGE_BP = 10;
export const SUBTITLE_NUDGE_FAST_BP = 100;
/** AAC bitrate for audio tracks a hard-subtitle export must re-encode, in kbit/s. */
export const SUBTITLE_VIDEO_AUDIO_KBPS = 192;
/** Size cap when the web client reads a bundled font (the subtitle font and the reading fonts). */
export const SUBTITLE_FONT_MAX_BYTES = 33554432;
/** Font size of a subtitle's speaker label, relative to the first line shown under it. */
export const SUBTITLE_SPEAKER_LABEL_SCALE = 0.7;
/** In "on change" mode, how long one speaker keeps talking before the label is shown again. */
export const SUBTITLE_SPEAKER_REPEAT_MS = 30000;
/** Longest speaker label on a subtitle, in grapheme clusters; longer ones are cut with an ellipsis. */
export const SUBTITLE_SPEAKER_LABEL_MAX_GRAPHEMES = 16;
/** Speaker labels are drawn only while at most this many subtitles are on screen together. */
export const SUBTITLE_SPEAKER_MAX_PARTS = 2;
/** How long a "saved to …" notice stays before it dismisses itself. */
export const SAVE_NOTICE_DISMISS_MS = 30000;
/** Timeout of one update check against the release feed. */
export const UPDATE_CHECK_TIMEOUT_MS = 15000;
/** How long the maintenance state entered before an update install lasts unless released first. */
export const UPDATE_INSTALL_MAINTENANCE_TTL_MS = 600000;
/** An update download that receives no bytes for this long drops the connection and resumes; also the connect timeout. */
export const UPDATE_DOWNLOAD_STALL_MS = 30000;
/** An update download gives up after this many reconnects in a row that gained no bytes; any progress resets the count. */
export const UPDATE_DOWNLOAD_RETRY_MAX = 5;
/** Backoff base of update download reconnects: attempt n waits `UPDATE_DOWNLOAD_RETRY_BASE_MS × 2^(n−1)`. */
export const UPDATE_DOWNLOAD_RETRY_BASE_MS = 1000;
/** Poll interval of a running backup export's progress. */
export const BACKUP_PROGRESS_POLL_MS = 1000;
/** How long a backup the server wrote waits to be downloaded before it is deleted. */
export const BACKUP_EXPORT_TTL_MS = 3600000;
/** Size cap of one UI preference value carried in a backup. */
export const BACKUP_UI_PREFERENCE_MAX_BYTES = 4096;
/** Size cap of all UI preferences carried in a backup together (1 MiB). */
export const BACKUP_UI_PREFERENCES_MAX_BYTES = 1048576;
/** Size cap of a backup's `header.json` (32 MiB). */
export const BACKUP_HEADER_MAX_BYTES = 33554432;
/** Size cap of a backup's `manifest.json` (32 MiB). */
export const BACKUP_MANIFEST_MAX_BYTES = 33554432;

/** Most figures one Content may hold, recently deleted ones included until they are purged. */
export const FIGURES_PER_CONTENT_MAX = 100;
/** Size cap of one stored figure image (WebP), 1 MiB; an encode above it is redone at a lower quality. */
export const FIGURE_IMAGE_MAX_BYTES = 1048576;
/** Size cap of an uploaded or pasted image before it is re-encoded, 20 MiB. */
export const FIGURE_UPLOAD_MAX_BYTES = 20971520;
/** Longest edge of a stored figure image, in pixels; larger pictures are scaled down. */
export const FIGURE_LONG_EDGE_MAX_PX = 2560;
/** Most pixels (width × height) an incoming image may declare; refused from its header before any decoding. */
export const FIGURE_PIXELS_MAX = 40000000;
/** WebP quality of a figure image, and the lowest quality a too-large encode may step down to. */
export const FIGURE_WEBP_QUALITY = 82;
export const FIGURE_WEBP_QUALITY_MIN = 50;
/** Length cap of a figure caption, in characters. */
export const FIGURE_CAPTION_MAX_CHARS = 2000;
/** Narrowest a figure may be shown, as a share of the reading column's width. */
export const FIGURE_WIDTH_MIN_RATIO = 0.25;
/** The three figure width steps, as shares of the reading column's width. */
export const FIGURE_WIDTH_SMALL = 0.4;
export const FIGURE_WIDTH_MEDIUM = 0.7;
export const FIGURE_WIDTH_LARGE = 1;
/** Width of a new figure until the user has picked one in this browser. */
export const FIGURE_WIDTH_DEFAULT = 0.7;
/** Days a deleted figure can still be restored; after that it is purged. */
export const FIGURE_DELETED_RETENTION_DAYS = 30;
/** Timeout of one frame capture or image normalization. */
export const FIGURE_PROCESS_TIMEOUT_MS = 20000;
/** Frame captures and image normalizations run at once, across all users. */
export const FIGURE_PROCESS_CONCURRENCY = 2;
/** Figure downloads prepared at once across the instance; waiting users take turns. */
export const FIGURE_DOWNLOAD_CONCURRENCY = 1;
/**
 * Cap on what one figure download sends: the file for one image, the whole ZIP archive for
 * several (1 GiB). Large enough that a full Content's captures go out as PNG in one piece; it
 * still bounds the file the page or the desktop window holds in memory while saving it.
 */
export const FIGURE_DOWNLOAD_MAX_BYTES = 1073741824;
/** FFmpeg `-q:v` of a figure downloaded as JPEG; smaller is sharper. */
export const FIGURE_JPEG_QSCALE = 2;

/** Size cap of one danmaku response body as sent (compressed), 8 MiB. */
export const DANMAKU_RESPONSE_MAX_BYTES = 8388608;
/** Size cap of a danmaku response once inflated, 32 MiB. */
export const DANMAKU_INFLATED_MAX_BYTES = 33554432;
/** Most danmaku items one snapshot keeps. */
export const DANMAKU_ITEMS_MAX = 20000;
/** Length cap of one danmaku item's text, in characters. */
export const DANMAKU_TEXT_MAX_CHARS = 100;
/** Timeout of one danmaku request. */
export const DANMAKU_FETCH_TIMEOUT_MS = 15000;
/** Least time between two danmaku requests for one Content. */
export const DANMAKU_FETCH_COOLDOWN_MS = 30000;
/** Most danmaku elements on screen at once. */
export const DANMAKU_ONSCREEN_MAX = 120;
/** Most danmaku items waiting for a free lane; older ones are dropped first. */
export const DANMAKU_QUEUE_MAX = 300;
/** Time a scrolling danmaku takes to cross the picture at normal speed. */
export const DANMAKU_SCROLL_MS = 8000;
/** Time a top or bottom danmaku stays at normal speed. */
export const DANMAKU_FIXED_MS = 4000;

/** Most entries one content pack may hold. */
export const CONTENT_PACK_ENTRIES_MAX = 20000;
/** Size cap of one JSON document inside a content pack, 64 MiB. */
export const CONTENT_PACK_DOCUMENT_MAX_BYTES = 67108864;
/** Most bytes all JSON documents of one content pack may hold together (they stay parsed in memory from preview to commit). */
export const CONTENT_PACK_DOCUMENTS_TOTAL_MAX_BYTES = 268435456;
/** A hand-picked merge target whose duration differs from the carried Content's by more than this is warned about. */
export const CONTENT_PACK_MERGE_DURATION_WARN_MS = 10000;
/** How often the content pack dialogs ask how an export or import job is doing. */
export const CONTENT_PACK_POLL_MS = 1000;
/** How long a pack the server built waits to be downloaded before it is deleted. */
export const CONTENT_PACK_EXPORT_TTL_MS = 3600000;
/** How long a previewed import waits for the user's decisions before its staging is discarded. */
export const CONTENT_PACK_PREVIEW_TTL_MS = 3600000;

/** Contents one bulk move to the trash accepts. */
export const CONTENT_TRASH_BATCH_MAX = 200;
/** How long a delete waits for the cancelled tasks of its contents to stop running. */
export const CONTENT_TRASH_DRAIN_TIMEOUT_MS = 10000;
/** How long a listed platform collection stays cached for its preview pages and the import that follows. */
export const COLLECTION_PREVIEW_TTL_MS = 600000;
/** Collection previews cached at once across all users. */
export const COLLECTION_PREVIEW_CACHE_MAX = 32;
/** Collection previews cached at once for one user. */
export const COLLECTION_PREVIEW_PER_USER_MAX = 4;
/** Entries of a platform collection a preview lists; later ones are reported but not listed. */
export const COLLECTION_PREVIEW_ITEMS_MAX = 1000;
/** Entries of a preview whose details are resolved per page. */
export const COLLECTION_PREVIEW_PAGE_SIZE = 50;
/** Shown preview entries above which the preview offers a title filter. */
export const COLLECTION_PREVIEW_FILTER_MIN = 20;
/** Collection entries whose platform parts are resolved at once. */
export const PLATFORM_COLLECTION_RESOLVE_CONCURRENCY = 3;
/** How long a transient "done" notice stays before it dismisses itself. */
export const TOAST_DISMISS_MS = 6000;
/** How long a copy button shows that it copied before it reads "copy" again. */
export const COPY_FEEDBACK_MS = 1500;
/**
 * After a two-step button asks for confirmation, presses within this time do not confirm: a
 * double click or a held Enter key would otherwise run the destructive action the user only
 * meant to start.
 */
export const TWO_STEP_GUARD_MS = 500;
