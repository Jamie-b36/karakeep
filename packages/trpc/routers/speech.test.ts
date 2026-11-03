import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";

import {
  bookmarkLinks,
  bookmarks,
  speechPreparationsTable,
} from "@karakeep/db/schema";
import { BookmarkTypes } from "@karakeep/shared/types/bookmarks";
import {
  readableSpeechText,
  speechContentVersion,
} from "@karakeep/shared/utils/speech";

import type { CustomTestContext } from "../testUtils";
import { defaultBeforeEach } from "../testUtils";

beforeEach<CustomTestContext>(defaultBeforeEach(true));

const HTML = "<p>Hello read-aloud world.</p>";

async function seedArticle(
  ctx: CustomTestContext,
  callerIndex: 0 | 1,
  htmlContent: string,
) {
  const api = ctx.apiCallers[callerIndex].bookmarks;
  const bookmark = await api.createBookmark({
    url: `https://example.com/article-${Math.random()}`,
    type: BookmarkTypes.LINK,
  });
  await ctx.db
    .update(bookmarkLinks)
    .set({ htmlContent })
    .where(eq(bookmarkLinks.id, bookmark.id));
  const [row] = await ctx.db
    .select({ userId: bookmarks.userId })
    .from(bookmarks)
    .where(eq(bookmarks.id, bookmark.id));
  return { bookmark, userId: row!.userId };
}

async function seedProgress(
  ctx: CustomTestContext,
  bookmarkId: string,
  userId: string,
  overrides: Partial<{
    contentVersion: string | null;
    verifiedThrough: number;
    totalCodepoints: number | null;
    updatedAt: Date;
  }> = {},
) {
  const text = readableSpeechText(HTML);
  const total = Array.from(text).length;
  await ctx.db.insert(speechPreparationsTable).values({
    bookmarkId,
    userId,
    contentVersion: overrides.contentVersion ?? speechContentVersion(text),
    verifiedThrough: overrides.verifiedThrough ?? total,
    totalCodepoints: overrides.totalCodepoints ?? total,
    updatedAt: overrides.updatedAt ?? new Date(),
  });
}

describe("Speech Routes", () => {
  test<CustomTestContext>("lists ready articles with verified progress", async ({
    apiCallers,
    db,
  }) => {
    const { bookmark, userId } = await seedArticle(
      { apiCallers, db } as CustomTestContext,
      0,
      HTML,
    );
    await seedProgress(
      { apiCallers, db } as CustomTestContext,
      bookmark.id,
      userId,
    );

    const res = await apiCallers[0].speech.list();
    expect(res.items).toHaveLength(1);
    expect(res.items[0]!.bookmark.id).toEqual(bookmark.id);
    expect(res.items[0]!.audio.state).toEqual("ready");
    expect(res.items[0]!.audio.verifiedCodepoints).toBeGreaterThan(0);
  });

  test<CustomTestContext>("distinguishes partial progress, stale versions and unavailable text", async ({
    apiCallers,
    db,
  }) => {
    const partialArticle = await seedArticle(
      { apiCallers, db } as CustomTestContext,
      0,
      HTML,
    );
    await seedProgress(
      { apiCallers, db } as CustomTestContext,
      partialArticle.bookmark.id,
      partialArticle.userId,
      { verifiedThrough: 2 },
    );
    const staleArticle = await seedArticle(
      { apiCallers, db } as CustomTestContext,
      0,
      HTML,
    );
    await seedProgress(
      { apiCallers, db } as CustomTestContext,
      staleArticle.bookmark.id,
      staleArticle.userId,
      { contentVersion: speechContentVersion("older content") },
    );
    const imageOnly = await seedArticle(
      { apiCallers, db } as CustomTestContext,
      0,
      "<img src='x'>",
    );
    await seedProgress(
      { apiCallers, db } as CustomTestContext,
      imageOnly.bookmark.id,
      imageOnly.userId,
    );

    const res = await apiCallers[0].speech.list();
    const states = Object.fromEntries(
      res.items.map((item) => [item.bookmark.id, item.audio.state]),
    );
    expect(states[partialArticle.bookmark.id]).toEqual("preparing");
    expect(states[staleArticle.bookmark.id]).toEqual("content_changed");
    expect(states[imageOnly.bookmark.id]).toEqual("unavailable");
  });

  test<CustomTestContext>("never exposes other users' preparation rows and requires auth", async ({
    apiCallers,
    db,
    unauthedAPICaller,
  }) => {
    const mine = await seedArticle(
      { apiCallers, db } as CustomTestContext,
      0,
      HTML,
    );
    const theirs = await seedArticle(
      { apiCallers, db } as CustomTestContext,
      1,
      HTML,
    );
    await seedProgress(
      { apiCallers, db } as CustomTestContext,
      mine.bookmark.id,
      mine.userId,
    );
    await seedProgress(
      { apiCallers, db } as CustomTestContext,
      theirs.bookmark.id,
      theirs.userId,
    );

    const mineList = await apiCallers[0].speech.list();
    expect(mineList.items.map((item) => item.bookmark.id)).toEqual([
      mine.bookmark.id,
    ]);

    const theirsList = await apiCallers[1].speech.list();
    expect(theirsList.items.map((item) => item.bookmark.id)).toEqual([
      theirs.bookmark.id,
    ]);

    await expect(unauthedAPICaller.speech.list()).rejects.toThrowError();
  });

  test<CustomTestContext>("drops rows whose bookmark was deleted", async ({
    apiCallers,
    db,
  }) => {
    const { bookmark, userId } = await seedArticle(
      { apiCallers, db } as CustomTestContext,
      0,
      HTML,
    );
    await seedProgress(
      { apiCallers, db } as CustomTestContext,
      bookmark.id,
      userId,
    );
    await apiCallers[0].bookmarks.deleteBookmark({ bookmarkId: bookmark.id });

    const res = await apiCallers[0].speech.list();
    expect(res.items).toEqual([]);
    const rows = await db
      .select()
      .from(speechPreparationsTable)
      .where(eq(speechPreparationsTable.bookmarkId, bookmark.id));
    expect(rows).toEqual([]);
  });
});
