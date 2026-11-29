import { and, desc, eq, isNotNull, ne, not, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import cron from "node-cron";

import { db } from "@karakeep/db";
import {
  bookmarkLinks,
  bookmarkTags,
  bookmarks,
  rssFeedImportsTable,
  rssFeedsTable,
  speechPreparationsTable,
  tagsOnBookmarks,
} from "@karakeep/db/schema";
import {
  enqueueSpeechPreparation,
  getCachedSpeechChunks,
  SpeechBusyError,
  SpeechPreparationQueue,
  synthesizeTimedSpeech,
  zSpeechPreparationRequestSchema,
} from "@karakeep/shared-server";
import type { ZSpeechPreparationRequest } from "@karakeep/shared-server";
import serverConfig from "@karakeep/shared/config";
import logger from "@karakeep/shared/logger";
import {
  getQueueClient,
  QueueRetryAfterError,
} from "@karakeep/shared/queueing";
import type { DequeuedJob } from "@karakeep/shared/queueing";
import {
  BookmarkTypes,
  DAILY_READING_TAG_NORMALIZED,
} from "@karakeep/shared/types/bookmarks";
import { SPEECH_CACHE_BATCH_SIZE } from "@karakeep/shared/types/speech";
import {
  chunkKokoroSpeech,
  PREPARED_SPEECH_VOICE,
  readableSpeechText,
  speechContentVersion,
} from "@karakeep/shared/utils/speech";
import { Bookmark } from "@karakeep/trpc/models/bookmarks";

let preparingRecentSpeech = false;

// Read-aloud progress lives in one row per article (speechPreparations).
// verifiedThrough records the latest verification, including regressions after
// cache eviction. Verification reflects the bounded Kokoro cache at update time:
// eviction makes an article cold again until the next reconciliation pass.
async function saveSpeechProgress(
  bookmarkId: string,
  userId: string,
  version: string,
  verifiedThrough: number,
  text: string,
): Promise<void> {
  const total = Array.from(text).length;
  if (total === 0) return;
  await db
    .insert(speechPreparationsTable)
    .values({
      bookmarkId,
      userId,
      contentVersion: version,
      verifiedThrough,
      totalCodepoints: total,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: speechPreparationsTable.bookmarkId,
      setWhere: eq(speechPreparationsTable.disabled, false),
      set: {
        userId,
        contentVersion: version,
        // A missing cached chunk must revoke an earlier ready state.
        verifiedThrough,
        totalCodepoints: total,
        updatedAt: new Date(),
      },
    });
}

async function clearSpeechProgress(bookmarkId: string): Promise<void> {
  await db
    .delete(speechPreparationsTable)
    .where(
      and(
        eq(speechPreparationsTable.bookmarkId, bookmarkId),
        eq(speechPreparationsTable.disabled, false),
      ),
    );
}

// Per-pass read-aloud quotas, keeping each user's audio focused on their most
// recent reading material: daily picks, RSS articles, then main-library
// articles. Missing pools never steal another pool's quota.
const DAILY_READING_QUOTA = 5;
const RSS_QUOTA = 3;
const MAIN_QUOTA = 2;

const typicalColumns = {
  id: bookmarks.id,
  userId: bookmarks.userId,
  htmlContent: bookmarkLinks.htmlContent,
  contentAssetId: bookmarkLinks.contentAssetId,
};

// RSS provenance: sourced from RSS or imported by one of the user's feeds (an
// unsaved feed import keeps source web/api, so the import join is required).
// Mirrors buildRssOnlyFilter in @karakeep/trpc/models/bookmarks.ts.
function rssMembershipFilter(ownerId: string) {
  return or(
    eq(bookmarks.source, "rss"),
    sql`EXISTS (SELECT 1 FROM ${rssFeedImportsTable} INNER JOIN ${rssFeedsTable} ON ${rssFeedsTable.id} = ${rssFeedImportsTable.rssFeedId} WHERE ${rssFeedImportsTable.bookmarkId} = ${bookmarks.id} AND ${rssFeedsTable.userId} = ${ownerId})`,
  ) as SQL;
}

// Daily reading: any link tagged by the external script — match via the
// schema's normalizedName so Daily Reading/daily-reading variants all count.
function dailyReadingFilter(ownerId: string) {
  return sql`EXISTS (SELECT 1 FROM ${tagsOnBookmarks} INNER JOIN ${bookmarkTags} ON ${bookmarkTags.id} = ${tagsOnBookmarks.tagId} WHERE ${tagsOnBookmarks.bookmarkId} = ${bookmarks.id} AND ${bookmarkTags.userId} = ${ownerId} AND ${bookmarkTags.normalizedName} = ${DAILY_READING_TAG_NORMALIZED})`;
}

const PAGE_SIZE = 25;

const preparationEnabled = sql`not exists (
  select 1 from ${speechPreparationsTable}
  where ${speechPreparationsTable.bookmarkId} = ${bookmarks.id}
    and ${speechPreparationsTable.disabled} = 1
)`;

async function recentPoolPage(
  ownerId: string,
  filter: SQL | undefined,
  offset: number,
) {
  return db
    .select(typicalColumns)
    .from(bookmarks)
    .innerJoin(bookmarkLinks, eq(bookmarks.id, bookmarkLinks.id))
    .where(
      and(
        eq(bookmarks.userId, ownerId),
        eq(bookmarks.type, BookmarkTypes.LINK),
        eq(bookmarks.archived, false),
        preparationEnabled,
        or(
          ne(bookmarkLinks.htmlContent, ""),
          isNotNull(bookmarkLinks.contentAssetId),
        ),
        filter,
      ),
    )
    .orderBy(desc(bookmarks.createdAt), desc(bookmarks.id))
    .limit(PAGE_SIZE)
    .offset(offset);
}

interface SpeechPoolSpec {
  name: "daily" | "rss" | "main";
  quota: number;
  filter: (ownerId: string) => SQL | undefined;
  allowUnsaved: boolean;
}

const SPEECH_POOLS: SpeechPoolSpec[] = [
  {
    name: "daily",
    quota: DAILY_READING_QUOTA,
    filter: (owner) => dailyReadingFilter(owner),
    // The external script may save daily picks as unsaved bookmarks.
    allowUnsaved: true,
  },
  {
    name: "rss",
    quota: RSS_QUOTA,
    filter: (owner) =>
      and(rssMembershipFilter(owner), not(dailyReadingFilter(owner))),
    // Unsaved (unread) RSS articles get audio so they are ready to listen.
    allowUnsaved: true,
  },
  {
    name: "main",
    quota: MAIN_QUOTA,
    filter: (owner) =>
      and(
        eq(bookmarks.inLibrary, true),
        not(or(rssMembershipFilter(owner), dailyReadingFilter(owner)) as SQL),
      ),
    allowUnsaved: false,
  },
];

export async function prepareRecentSpeech(): Promise<void> {
  if (
    !serverConfig.speech.kokoroUrl ||
    !serverConfig.speech.kokoroToken ||
    preparingRecentSpeech
  )
    return;
  preparingRecentSpeech = true;
  try {
    let prepared = 0;
    const poolCounts = { daily: 0, rss: 0, main: 0 };
    const owners = await db.query.users.findMany({ columns: { id: true } });
    for (const owner of owners) {
      // Daily precedence, then RSS, then main. A pass never prepares the same
      // article in more than one pool, so overlaps consume a single slot.
      const seen = new Set<string>();
      for (const pool of SPEECH_POOLS) {
        let poolPrepared = 0;
        for (let offset = 0; poolPrepared < pool.quota; offset += PAGE_SIZE) {
          const recent = await recentPoolPage(
            owner.id,
            pool.filter(owner.id),
            offset,
          );
          for (const bookmark of recent) {
            if (seen.has(bookmark.id)) continue;
            let html: string | null;
            try {
              html = await Bookmark.getBookmarkHtmlContent(
                bookmark,
                bookmark.userId,
              );
            } catch {
              logger.warn(
                `[speech] Could not read article ${bookmark.id} during backfill`,
              );
              continue;
            }
            if (!readableSpeechText(html ?? "")) continue;
            await enqueueSpeechPreparation(bookmark.id, {
              groupId: bookmark.userId,
              allowUnsaved: pool.allowUnsaved,
            });
            seen.add(bookmark.id);
            prepared++;
            poolCounts[pool.name]++;
            if (++poolPrepared === pool.quota) break;
          }
          if (recent.length < PAGE_SIZE) break;
        }
      }
    }
    logger.info(
      `[speech] Queued ${prepared} articles for complete Emma preparation (daily=${poolCounts.daily}, rss=${poolCounts.rss}, main=${poolCounts.main})`,
    );
  } finally {
    preparingRecentSpeech = false;
  }
}

export const SpeechPreparationSchedulingWorker = cron.schedule(
  "*/30 * * * *",
  async () => {
    try {
      await prepareRecentSpeech();
    } catch (error) {
      logger.error(`[speech] Could not queue recent articles: ${error}`);
    }
  },
  { runOnInit: false, scheduled: false },
);

export async function runSpeechPreparation(
  job: DequeuedJob<ZSpeechPreparationRequest>,
): Promise<void> {
  if (!serverConfig.speech.kokoroUrl || !serverConfig.speech.kokoroToken)
    return;
  job.abortSignal.throwIfAborted();
  const bookmark = await db.query.bookmarks.findFirst({
    where: and(eq(bookmarks.id, job.data.bookmarkId), preparationEnabled),
    with: { link: true },
  });
  // Unsaved daily/RSS articles are read-aloud targets too, so only archived
  // links and missing links are excluded here; queue producers apply policy.
  if (!bookmark || bookmark.archived || !bookmark.link) return;
  const html = await Bookmark.getBookmarkHtmlContent(
    bookmark.link,
    bookmark.userId,
  );
  const text = readableSpeechText(html ?? "");
  if (!text) {
    // No read-aloud text (e.g. image-only article): stop tracking progress.
    await clearSpeechProgress(bookmark.id);
    return;
  }
  const version = speechContentVersion(text);
  // Editing or re-crawling an article restarts preparation using its new content.
  const start =
    job.data.contentVersion && job.data.contentVersion !== version
      ? 0
      : job.data.start;
  const chunk = chunkKokoroSpeech(bookmark.id, text, start, version);
  if (!chunk?.content) return;
  const verifying = job.data.verify && job.data.contentVersion === version;
  let next: PreparationStep | null;
  try {
    if (!verifying) {
      await synthesizeTimedSpeech(chunk.content, PREPARED_SPEECH_VOICE, {
        article: bookmark.id,
        background: true,
        signal: job.abortSignal,
      });
    }
    next =
      !verifying && chunk.truncated
        ? { start: chunk.range.end }
        : await verifySpeechBatch(
            bookmark.id,
            text,
            version,
            verifying ? start : 0,
            job.abortSignal,
          );
  } catch (error) {
    if (error instanceof SpeechBusyError) {
      throw new QueueRetryAfterError(
        "Speech is serving a listener",
        Math.max(1000, (error.retryAfterSeconds ?? 30) * 1000),
      );
    }
    throw error;
  }
  job.abortSignal.throwIfAborted();
  // Record cache-verification progress on the durable speechPreparations row:
  // null means every canonical chunk was found in the bounded cache.
  if (verifying || !chunk.truncated) {
    await saveSpeechProgress(
      bookmark.id,
      bookmark.userId,
      version,
      next === null ? Array.from(text).length : next.start,
      text,
    );
  }
  if (next !== null) {
    if (
      !next.verify &&
      !job.data.verify &&
      next.start === start &&
      job.data.contentVersion === version
    )
      throw new Error("Speech cache did not retain generated audio");
    await SpeechPreparationQueue.enqueue(
      {
        bookmarkId: bookmark.id,
        ...next,
        contentVersion: version,
      },
      {
        priority: job.priority,
        groupId: bookmark.userId,
        idempotencyKey: `speech:${bookmark.id}:${version}:${next.verify ? "verify:" : ""}${next.start}`,
      },
    );
  } else {
    logger.info(`[speech] Article ${bookmark.id} fully prepared with Emma`);
  }
}

interface PreparationStep {
  start: number;
  verify?: true;
}

async function verifySpeechBatch(
  bookmarkId: string,
  text: string,
  version: string,
  start: number,
  signal: AbortSignal,
): Promise<PreparationStep | null> {
  const batch = [];
  for (let i = 0; i < SPEECH_CACHE_BATCH_SIZE; i++) {
    const chunk = chunkKokoroSpeech(bookmarkId, text, start, version);
    if (!chunk?.content) break;
    batch.push(chunk);
    start = chunk.range.end;
    if (!chunk.truncated) break;
  }
  if (!batch.length) return null;
  const cached = await getCachedSpeechChunks(
    batch.map((c) => c.content),
    PREPARED_SPEECH_VOICE,
    { article: bookmarkId, background: true, signal },
  );
  const missing = cached.findIndex((hit) => !hit);
  if (missing >= 0) return { start: batch[missing]!.range.start };
  // Keep verification durable and bounded by the same 90-second job deadline.
  return batch[batch.length - 1]!.truncated ? { start, verify: true } : null;
}

export class SpeechWorker {
  static async build() {
    logger.info("Starting speech preparation worker ...");
    return (await getQueueClient()).createRunner(
      SpeechPreparationQueue,
      {
        run: runSpeechPreparation,
        onError: async (job) => {
          logger.error(
            `[speech][${job.id}] Preparation failed: bookmark=${job.data?.bookmarkId ?? "unknown"} start=${job.data?.start ?? "unknown"} version=${job.data?.contentVersion ?? "initial"} retriesLeft=${job.numRetriesLeft}: ${job.error.message}`,
          );
        },
      },
      {
        concurrency: 1,
        pollIntervalMs: 1000,
        timeoutSecs: 90,
        validator: zSpeechPreparationRequestSchema,
      },
    );
  }
}
