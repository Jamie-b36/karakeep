import { TRPCError } from "@trpc/server";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";

import {
  bookmarkLinks,
  bookmarks,
  speechPreparationsTable,
} from "@karakeep/db/schema";
import {
  BookmarkTypes,
  zBookmarkSchema,
} from "@karakeep/shared/types/bookmarks";
import {
  readableSpeechText,
  speechContentVersion,
} from "@karakeep/shared/utils/speech";

import {
  enqueueSpeechPreparation,
  setArticleSpeechCache,
} from "@karakeep/shared-server";

import type { AuthedContext } from "../index";
import { createScopedAuthedProcedure, router } from "../index";
import { Bookmark } from "../models/bookmarks";

export const MAX_SPEECH_TRACKED_ARTICLES = 30;

// Progress rows exist for any article the preparation worker has started (or
// finished) verifying.
const speechProcedure = createScopedAuthedProcedure("bookmarks");

export const zSpeechAudioStatusSchema = z.object({
  state: z.enum(["ready", "preparing", "content_changed", "unavailable"]),
  verifiedCodepoints: z.number().int().nonnegative(),
  totalCodepoints: z.number().int().nonnegative(),
  // When the row was last written by a cache verification, i.e. the last time
  // this article's cached chunks were confirmed against the Kokoro cache.
  verifiedAt: z.date(),
});
export type ZSpeechAudioStatus = z.infer<typeof zSpeechAudioStatusSchema>;

export const zSpeechListResponseSchema = z.object({
  items: z.array(
    z.object({
      bookmark: zBookmarkSchema,
      audio: zSpeechAudioStatusSchema,
    }),
  ),
});
export type ZSpeechListResponse = z.infer<typeof zSpeechListResponseSchema>;

const audioInput = z.object({ bookmarkId: z.string() });

export const speechAppRouter = router({
  generate: speechProcedure
    .input(audioInput)
    .mutation(async ({ ctx, input }) => {
      const bookmark = await Bookmark.fromId(ctx, input.bookmarkId, true);
      bookmark.ensureOwnership();
      const { archived, content } = bookmark.asZBookmark();
      const text =
        content.type === BookmarkTypes.LINK &&
        readableSpeechText(content.htmlContent ?? "");
      if (!text || archived)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This article cannot be prepared for listening.",
        });
      await setArticleSpeechCache(bookmark.id, true);
      const progress = {
        disabled: false,
        contentVersion: speechContentVersion(text),
        verifiedThrough: 0,
        totalCodepoints: Array.from(text).length,
        updatedAt: new Date(),
      };
      await ctx.db
        .insert(speechPreparationsTable)
        .values({ bookmarkId: bookmark.id, userId: ctx.user.id, ...progress })
        .onConflictDoUpdate({
          target: speechPreparationsTable.bookmarkId,
          set: progress,
        });
      await enqueueSpeechPreparation(bookmark.id, { allowUnsaved: true });
    }),
  remove: speechProcedure.input(audioInput).mutation(async ({ ctx, input }) => {
    const bookmark = await Bookmark.fromId(ctx, input.bookmarkId, false);
    bookmark.ensureOwnership();
    if (bookmark.asZBookmark().content.type !== BookmarkTypes.LINK) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "This bookmark is not an article.",
      });
    }
    await setArticleSpeechCache(bookmark.id, false);
    const progress = {
      disabled: true,
      contentVersion: null,
      verifiedThrough: 0,
      totalCodepoints: null,
      updatedAt: new Date(),
    };
    await ctx.db
      .insert(speechPreparationsTable)
      .values({ bookmarkId: bookmark.id, userId: ctx.user.id, ...progress })
      .onConflictDoUpdate({
        target: speechPreparationsTable.bookmarkId,
        set: progress,
      });
  }),
  // Articles with read-aloud preparation progress and whether their canonical
  // audio chunks were all found in the cache at the last verification.
  list: speechProcedure
    .output(zSpeechListResponseSchema)
    .query(async ({ ctx }) => {
      const rows = await ctx.db
        .select({
          bookmarkId: speechPreparationsTable.bookmarkId,
          contentVersion: speechPreparationsTable.contentVersion,
          verifiedThrough: speechPreparationsTable.verifiedThrough,
          totalCodepoints: speechPreparationsTable.totalCodepoints,
          updatedAt: speechPreparationsTable.updatedAt,
          linkHtmlContent: bookmarkLinks.htmlContent,
          linkContentAssetId: bookmarkLinks.contentAssetId,
        })
        .from(speechPreparationsTable)
        // Ownership check: only the owner's own preparation rows are exposed.
        .innerJoin(
          bookmarks,
          and(
            eq(bookmarks.id, speechPreparationsTable.bookmarkId),
            eq(bookmarks.userId, ctx.user.id),
          ),
        )
        .leftJoin(
          bookmarkLinks,
          eq(bookmarkLinks.id, speechPreparationsTable.bookmarkId),
        )
        .where(
          and(
            eq(speechPreparationsTable.userId, ctx.user.id),
            eq(speechPreparationsTable.disabled, false),
          ),
        )
        .orderBy(desc(speechPreparationsTable.updatedAt))
        .limit(MAX_SPEECH_TRACKED_ARTICLES);

      const loaded = await Bookmark.loadMulti(ctx, {
        ids: rows.map((r) => r.bookmarkId),
        sortOrder: "desc",
        includeContent: false,
      });
      const bookmarksById = new Map(
        loaded.bookmarks.map((b) => [b.id, b.asZBookmark()]),
      );

      const items = [];
      for (const row of rows) {
        const bookmark = bookmarksById.get(row.bookmarkId);
        // Skip missing bookmarks and non-link types (they have no read-aloud text).
        if (!bookmark || bookmark.content.type !== BookmarkTypes.LINK) continue;
        items.push({
          bookmark,
          audio: await speechStatus(ctx, row),
        });
        if (items.length >= MAX_SPEECH_TRACKED_ARTICLES) break;
      }
      return { items };
    }),
});

async function speechStatus(
  ctx: AuthedContext,
  row: {
    contentVersion: string | null;
    verifiedThrough: number;
    totalCodepoints: number | null;
    updatedAt: Date;
    linkHtmlContent: string | null;
    linkContentAssetId: string | null;
  },
): Promise<ZSpeechAudioStatus> {
  let currentVersion: string | null = null;
  let currentTotal = 0;
  let html: string | null = null;
  try {
    html = await Bookmark.getBookmarkHtmlContent(
      {
        contentAssetId: row.linkContentAssetId,
        htmlContent: row.linkHtmlContent,
      },
      ctx.user.id,
    );
  } catch {
    html = null;
  }
  const text = readableSpeechText(html ?? "");
  if (text) {
    currentVersion = speechContentVersion(text);
    currentTotal = Array.from(text).length;
  }
  const state: ZSpeechAudioStatus["state"] =
    !currentVersion || !row.contentVersion
      ? "unavailable"
      : currentVersion !== row.contentVersion
        ? "content_changed"
        : row.verifiedThrough >= currentTotal
          ? "ready"
          : "preparing";
  return {
    state,
    verifiedCodepoints: row.verifiedThrough,
    totalCodepoints: row.totalCodepoints ?? currentTotal,
    verifiedAt: row.updatedAt,
  };
}
