import { and, desc, eq, isNotNull, ne, or } from "drizzle-orm";
import cron from "node-cron";

import { db } from "@karakeep/db";
import { bookmarkLinks, bookmarks } from "@karakeep/db/schema";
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
import { BookmarkTypes } from "@karakeep/shared/types/bookmarks";
import { SPEECH_CACHE_BATCH_SIZE } from "@karakeep/shared/types/speech";
import {
  chunkKokoroSpeech,
  PREPARED_SPEECH_VOICE,
  readableSpeechText,
  speechContentVersion,
} from "@karakeep/shared/utils/speech";
import { Bookmark } from "@karakeep/trpc/models/bookmarks";

let preparingRecentSpeech = false;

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
    const owners = await db.query.users.findMany({ columns: { id: true } });
    for (const owner of owners) {
      let userPrepared = 0;
      for (let offset = 0; userPrepared < 10; offset += 25) {
        const recent = await db
          .select({
            id: bookmarks.id,
            userId: bookmarks.userId,
            htmlContent: bookmarkLinks.htmlContent,
            contentAssetId: bookmarkLinks.contentAssetId,
          })
          .from(bookmarks)
          .innerJoin(bookmarkLinks, eq(bookmarks.id, bookmarkLinks.id))
          .where(
            and(
              eq(bookmarks.userId, owner.id),
              eq(bookmarks.type, BookmarkTypes.LINK),
              eq(bookmarks.inLibrary, true),
              eq(bookmarks.archived, false),
              or(
                ne(bookmarkLinks.htmlContent, ""),
                isNotNull(bookmarkLinks.contentAssetId),
              ),
            ),
          )
          .orderBy(desc(bookmarks.createdAt), desc(bookmarks.id))
          .limit(25)
          .offset(offset);
        for (const bookmark of recent) {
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
          });
          prepared++;
          if (++userPrepared === 10) break;
        }
        if (recent.length < 25) break;
      }
    }
    logger.info(
      `[speech] Queued ${prepared} main-library articles for complete Emma preparation`,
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
    where: eq(bookmarks.id, job.data.bookmarkId),
    with: { link: true },
  });
  if (!bookmark?.inLibrary || bookmark.archived || !bookmark.link) return;
  const html = await Bookmark.getBookmarkHtmlContent(
    bookmark.link,
    bookmark.userId,
  );
  const text = readableSpeechText(html ?? "");
  if (!text) return;
  const version = speechContentVersion(text);
  // Editing or re-crawling an article restarts preparation using its new content.
  const start =
    job.data.contentVersion && job.data.contentVersion !== version
      ? 0
      : job.data.start;
  const chunk = chunkKokoroSpeech(bookmark.id, text, start, version);
  if (!chunk?.content) return;
  let next: PreparationStep | null;
  try {
    const verifying = job.data.verify && job.data.contentVersion === version;
    if (!verifying) {
      await synthesizeTimedSpeech(chunk.content, PREPARED_SPEECH_VOICE, {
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
    { background: true, signal },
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
