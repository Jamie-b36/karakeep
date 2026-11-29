import Database from "better-sqlite3";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class SpeechBusyError extends Error {
    constructor(public retryAfterSeconds = 30) {
      super("Busy");
    }
  }
  const select = {
    from: vi.fn().mockReturnThis(),
    innerJoin: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    offset: vi.fn(),
  };
  return {
    select,
    find: vi.fn(),
    owners: vi.fn(),
    insertValues: vi.fn(),
    insertConflict: vi.fn(),
    deleteWhere: vi.fn(),
    createRunner: vi.fn(),
    errorLog: vi.fn(),
    infoLog: vi.fn(),
    cacheStatus: vi.fn(),
    scheduledRun: null as (() => Promise<void>) | null,
    html: vi.fn(),
    synthesize: vi.fn(),
    enqueue: vi.fn(),
    initial: vi.fn(),
    SpeechBusyError,
    config: {
      speech: { kokoroUrl: "http://kokoro:4320", kokoroToken: "configured" },
    },
  };
});
vi.mock("@karakeep/db", () => ({
  db: {
    select: () => mocks.select,
    insert: () => ({
      values: (...values: unknown[]) => {
        mocks.insertValues(...values);
        return {
          onConflictDoUpdate: (...conflict: unknown[]) => {
            mocks.insertConflict(...conflict);
            return Promise.resolve();
          },
        };
      },
    }),
    delete: () => ({
      where: (...where: unknown[]) => {
        mocks.deleteWhere(...where);
        return Promise.resolve();
      },
    }),
    query: {
      bookmarks: { findFirst: mocks.find },
      users: { findMany: mocks.owners },
    },
  },
}));
vi.mock("@karakeep/shared/config", () => ({ default: mocks.config }));
vi.mock("@karakeep/shared/logger", () => ({
  default: { info: mocks.infoLog, error: mocks.errorLog, warn: vi.fn() },
}));
vi.mock("@karakeep/shared-server", () => ({
  enqueueSpeechPreparation: mocks.initial,
  getCachedSpeechChunks: mocks.cacheStatus,
  SpeechPreparationQueue: { enqueue: mocks.enqueue },
  SpeechBusyError: mocks.SpeechBusyError,
  synthesizeTimedSpeech: mocks.synthesize,
  zSpeechPreparationRequestSchema: undefined,
}));
vi.mock("@karakeep/trpc/models/bookmarks", () => ({
  Bookmark: { getBookmarkHtmlContent: mocks.html },
}));

vi.mock("node-cron", () => ({
  default: {
    schedule: (_expression: string, callback: () => Promise<void>) => {
      mocks.scheduledRun = callback;
      return { start: vi.fn(), stop: vi.fn() };
    },
  },
}));
vi.mock("@karakeep/shared/queueing", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@karakeep/shared/queueing")>()),
  getQueueClient: async () => ({ createRunner: mocks.createRunner }),
}));

import {
  chunkKokoroSpeech,
  readableSpeechText,
  speechContentVersion,
} from "@karakeep/shared/utils/speech";
import {
  prepareRecentSpeech,
  runSpeechPreparation,
  SpeechWorker,
} from "./speechWorker";

function job(start = 0, contentVersion?: string) {
  return {
    id: "job",
    data: { bookmarkId: "bookmark", start, contentVersion },
    priority: 50,
    runNumber: 0,
    abortSignal: new AbortController().signal,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.config.speech.kokoroUrl = "http://kokoro:4320";
  mocks.owners.mockResolvedValue([{ id: "owner" }]);
  mocks.find.mockResolvedValue({
    id: "bookmark",
    userId: "owner",
    inLibrary: true,
    link: { htmlContent: "html" },
  });
  mocks.html.mockResolvedValue(
    "<p>" + "Read this interesting article together. ".repeat(12) + "</p>",
  );
  mocks.synthesize.mockResolvedValue(undefined);
  mocks.cacheStatus.mockImplementation(async (texts: string[]) =>
    texts.map(() => true),
  );
  mocks.select.offset.mockResolvedValue([
    { id: "newest", userId: "owner" },
    { id: "older", userId: "owner" },
  ]);
});

describe("speech preparation", () => {
  it("seeds five daily, three RSS and two main readable articles per owner", async () => {
    // Each pool's only page returns two readable (< quota) rows with distinct
    // ids, so every pool contributes and the pass makes six enqueues.
    const row = (id: string) => ({ id, userId: "owner" });
    mocks.select.offset
      .mockResolvedValueOnce([row("daily-a"), row("daily-b")])
      .mockResolvedValueOnce([row("rss-a"), row("rss-b")])
      .mockResolvedValue([row("main-a"), row("main-b")]);
    await prepareRecentSpeech();
    expect(mocks.select.limit).toHaveBeenCalledWith(25);
    expect(mocks.initial.mock.calls).toEqual([
      // Daily pool first, tolerating unsaved (script-created) articles.
      ["daily-a", { groupId: "owner", allowUnsaved: true }],
      ["daily-b", { groupId: "owner", allowUnsaved: true }],
      // RSS pool, tolerating unsaved feed articles.
      ["rss-a", { groupId: "owner", allowUnsaved: true }],
      ["rss-b", { groupId: "owner", allowUnsaved: true }],
      // Main library pool stays restricted to saved articles.
      ["main-a", { groupId: "owner", allowUnsaved: false }],
      ["main-b", { groupId: "owner", allowUnsaved: false }],
    ]);
  });

  it("replaces unreadable newer articles until a pool's quota is met", async () => {
    const dailyReadable = Array.from({ length: 5 }, (_, index) => ({
      id: `daily-${index}`,
      userId: "owner",
      htmlContent: "<p>Daily article.</p>",
    }));
    const rssUnreadable = Array.from({ length: 25 }, (_, index) => ({
      id: `rss-empty-${index}`,
      userId: "owner",
      htmlContent: "<img src='image'>",
    }));
    const rssReadable = Array.from({ length: 25 }, (_, index) => ({
      id: `rss-${index}`,
      userId: "owner",
      htmlContent: "<p>RSS article.</p>",
    }));
    const mainReadable = Array.from({ length: 2 }, (_, index) => ({
      id: `main-${index}`,
      userId: "owner",
      htmlContent: "<p>Main article.</p>",
    }));
    mocks.select.offset
      .mockResolvedValueOnce(dailyReadable) // daily page 0
      .mockResolvedValueOnce(rssUnreadable) // rss page 0
      .mockResolvedValueOnce(rssReadable) // rss page 1
      .mockResolvedValueOnce(mainReadable); // main page 0
    mocks.html.mockImplementation(async (link) => link.htmlContent);
    await prepareRecentSpeech();
    expect(mocks.select.offset.mock.calls).toEqual([[0], [0], [25], [0]]);
    expect(mocks.initial.mock.calls.map(([id]) => id)).toEqual([
      "daily-0",
      "daily-1",
      "daily-2",
      "daily-3",
      "daily-4",
      "rss-0",
      "rss-1",
      "rss-2",
      "main-0",
      "main-1",
    ]);
  });

  it("prepares an article shared by daily and RSS pools only once", async () => {
    const shared = {
      id: "shared",
      userId: "owner",
      htmlContent: "<p>Shared.</p>",
    };
    const dailyOnly = {
      id: "daily-only",
      userId: "owner",
      htmlContent: "<p>Daily.</p>",
    };
    const rssOnly = {
      id: "rss-only",
      userId: "owner",
      htmlContent: "<p>RSS.</p>",
    };
    const mainOnly = {
      id: "main-only",
      userId: "owner",
      htmlContent: "<p>Main.</p>",
    };
    mocks.select.offset
      .mockResolvedValueOnce([shared, dailyOnly]) // daily page 0
      .mockResolvedValueOnce([shared, rssOnly]) // rss page 0
      .mockResolvedValueOnce([mainOnly]); // main page 0
    mocks.html.mockImplementation(async (link) => link.htmlContent);
    await prepareRecentSpeech();
    expect(mocks.initial.mock.calls.map(([id]) => id)).toEqual([
      "shared",
      "daily-only",
      "rss-only",
      "main-only",
    ]);
  });

  it("queues 5+3+2 readable articles independently for each user", async () => {
    mocks.owners.mockResolvedValue([{ id: "owner" }, { id: "second-owner" }]);
    let page = 0;
    mocks.select.offset.mockImplementation(async () => {
      const currentPage = page++;
      return Array.from({ length: 12 }, (_, index) => ({
        id: `article-${currentPage}-${index}`,
        userId: currentPage < 3 ? "owner" : "second-owner",
        htmlContent: "<p>Readable article.</p>",
      }));
    });
    mocks.html.mockImplementation(async (link) => link.htmlContent);
    await prepareRecentSpeech();
    expect(mocks.initial).toHaveBeenCalledTimes(20);
    expect(
      mocks.initial.mock.calls.filter(
        ([, options]) => options.groupId === "owner",
      ),
    ).toHaveLength(10);
    expect(
      mocks.initial.mock.calls.filter(
        ([, options]) => options.groupId === "second-owner",
      ),
    ).toHaveLength(10);
    expect(
      mocks.initial.mock.calls.filter(([id]) => id.startsWith("article-0")),
    ).toHaveLength(5);
    expect(
      mocks.initial.mock.calls.filter(([id]) => id.startsWith("article-1")),
    ).toHaveLength(3);
    expect(
      mocks.initial.mock.calls.filter(([id]) => id.startsWith("article-2")),
    ).toHaveLength(2);
    expect(mocks.select.offset.mock.calls).toEqual([
      [0],
      [0],
      [0],
      [0],
      [0],
      [0],
    ]);
    const dialect = new SQLiteSyncDialect();
    const filters = mocks.select.where.mock.calls
      .map(([sql]) => dialect.sqlToQuery(sql))
      .filter((q) => q.sql.includes('"bookmarks"."archived" = ?'));
    expect(filters[0]!.sql).toContain('"bookmarks"."userId" = ?');
    expect(filters[0]!.params).toContain("owner");
    expect(filters[0]!.params).toContain(0);
    expect(filters[3]!.params).toContain("second-owner");
  });

  it("reserves RSS slots for non-daily articles even beyond the daily quota", async () => {
    await prepareRecentSpeech();
    const dialect = new SQLiteSyncDialect();
    const filters = mocks.select.where.mock.calls.map(([filter]) =>
      dialect.sqlToQuery(filter),
    );
    const database = new Database(":memory:");
    try {
      database.exec(`
        CREATE TABLE bookmarks (id TEXT, userId TEXT, type TEXT, archived INTEGER, source TEXT, inLibrary INTEGER);
        CREATE TABLE bookmarkLinks (id TEXT, htmlContent TEXT, contentAssetId TEXT);
        CREATE TABLE bookmarkTags (id TEXT, userId TEXT, normalizedName TEXT);
        CREATE TABLE tagsOnBookmarks (bookmarkId TEXT, tagId TEXT);
        CREATE TABLE rssFeedImports (bookmarkId TEXT, rssFeedId TEXT);
        CREATE TABLE rssFeeds (id TEXT, userId TEXT);
        CREATE TABLE speechPreparations (bookmarkId TEXT, disabled INTEGER);
        INSERT INTO speechPreparations VALUES ('rss-disabled', 1);
        INSERT INTO bookmarkTags VALUES ('daily', 'owner', 'dailyreading');
      `);
      for (let i = 0; i < 8; i++) {
        database
          .prepare(
            "INSERT INTO bookmarks VALUES (?, 'owner', 'link', 0, 'rss', 0)",
          )
          .run(`daily-${i}`);
        database
          .prepare(
            "INSERT INTO bookmarkLinks VALUES (?, '<p>Read me</p>', NULL)",
          )
          .run(`daily-${i}`);
        database
          .prepare("INSERT INTO tagsOnBookmarks VALUES (?, 'daily')")
          .run(`daily-${i}`);
      }
      database.exec(`
        INSERT INTO bookmarks VALUES ('rss-only', 'owner', 'link', 0, 'rss', 0);
        INSERT INTO bookmarkLinks VALUES ('rss-only', '<p>Read me</p>', NULL);
        INSERT INTO bookmarks VALUES ('rss-disabled', 'owner', 'link', 0, 'rss', 0);
        INSERT INTO bookmarkLinks VALUES ('rss-disabled', '<p>Read me</p>', NULL);
      `);
      const rssFilter = filters[1]!;
      const selected = database
        .prepare(
          `SELECT bookmarks.id FROM bookmarks INNER JOIN bookmarkLinks ON bookmarks.id = bookmarkLinks.id WHERE ${rssFilter.sql}`,
        )
        .all(...rssFilter.params);
      expect(selected).toEqual([{ id: "rss-only" }]);
    } finally {
      database.close();
    }
  });

  it("reconciles again after a failed pass without requiring a restart", async () => {
    mocks.owners.mockRejectedValueOnce(new Error("Database unavailable"));
    await mocks.scheduledRun!();
    expect(mocks.errorLog).toHaveBeenCalledWith(
      expect.stringContaining("Could not queue recent articles"),
    );
    await mocks.scheduledRun!();
    expect(mocks.initial).toHaveBeenCalledTimes(2);
  });

  it("does not overlap reconciliation passes and releases the guard after completion", async () => {
    let finish!: (owners: { id: string }[]) => void;
    mocks.owners.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const running = prepareRecentSpeech();
    await mocks.scheduledRun!();
    expect(mocks.owners).toHaveBeenCalledOnce();
    finish([{ id: "owner" }]);
    await running;
    await mocks.scheduledRun!();
    expect(mocks.owners).toHaveBeenCalledTimes(2);
  });

  it("revisits a failed continuation and reaches the rest of the article", async () => {
    const text = "Read this interesting article together. ".repeat(12).trim();
    const version = speechContentVersion(text);
    await runSpeechPreparation(job());
    const next = mocks.enqueue.mock.calls[0]![0].start;
    mocks.synthesize.mockRejectedValueOnce(new Error("Synthesis unavailable"));
    await expect(runSpeechPreparation(job(next, version))).rejects.toThrow(
      "Synthesis unavailable",
    );
    expect(mocks.enqueue).toHaveBeenCalledOnce();

    mocks.select.offset.mockResolvedValue([
      { id: "bookmark", userId: "owner" },
    ]);
    await mocks.scheduledRun!();
    expect(mocks.initial).toHaveBeenCalledWith("bookmark", {
      groupId: "owner",
      allowUnsaved: true,
    });
    mocks.enqueue.mockClear();
    mocks.synthesize.mockClear();
    await runSpeechPreparation(job());
    for (const [continuation] of mocks.enqueue.mock.calls) {
      await runSpeechPreparation(
        job(continuation.start, continuation.contentVersion),
      );
    }
    expect(
      mocks.synthesize.mock.calls.map(([content]) => content).join(""),
    ).toBe(text);
  });

  it("logs failed chunk identity and retries remaining", async () => {
    await SpeechWorker.build();
    const callbacks = mocks.createRunner.mock.calls[0]![1];
    await callbacks.onError({
      ...job(160, "version"),
      numRetriesLeft: 0,
      error: new Error("Unavailable"),
    });
    expect(mocks.errorLog).toHaveBeenCalledWith(
      expect.stringContaining(
        "bookmark=bookmark start=160 version=version retriesLeft=0",
      ),
    );
  });

  it("generates only one Emma chunk per job and queues a versioned continuation", async () => {
    const request = { ...job(), priority: -2000 };
    await runSpeechPreparation(request);
    expect(mocks.html).toHaveBeenCalledWith(expect.anything(), "owner");
    expect(mocks.synthesize).toHaveBeenCalledOnce();
    const [text, voice, options] = mocks.synthesize.mock.calls[0]!;
    expect(Array.from(text).length).toBeLessThanOrEqual(320);
    expect(voice).toBe("kokoro:bf_emma");
    expect(options).toEqual({
      article: "bookmark",
      background: true,
      signal: request.abortSignal,
    });
    expect(mocks.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        bookmarkId: "bookmark",
        start: text.length,
        contentVersion: expect.stringMatching(/^sha256:/),
      }),
      expect.objectContaining({ groupId: "owner", priority: -2000 }),
    );
  });

  it("finishes without a continuation on the last chunk", async () => {
    mocks.html.mockResolvedValue("<p>Short article.</p>");
    await runSpeechPreparation(job());
    expect(mocks.synthesize).toHaveBeenCalledWith(
      "Short article.",
      "kokoro:bf_emma",
      expect.anything(),
    );
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("repairs missing earlier batches instead of declaring the article ready", async () => {
    mocks.html.mockResolvedValue(
      "<p>First paragraph.</p><p>Last paragraph.</p>",
    );
    const text = readableSpeechText(
      "<p>First paragraph.</p><p>Last paragraph.</p>",
    );
    const version = speechContentVersion(text);
    const first = chunkKokoroSpeech("bookmark", text, 0, version)!;
    mocks.cacheStatus.mockResolvedValueOnce([false, true]);
    await runSpeechPreparation(job(first.range.end, version));
    expect(mocks.enqueue).toHaveBeenCalledWith(
      { bookmarkId: "bookmark", start: 0, contentVersion: version },
      expect.anything(),
    );
    expect(mocks.infoLog).not.toHaveBeenCalledWith(
      expect.stringContaining("fully prepared"),
    );
  });

  it("checks every batch of a long article before declaring it ready", async () => {
    mocks.html.mockResolvedValue("<p>Paragraph.</p>".repeat(70));
    const text = readableSpeechText("<p>Paragraph.</p>".repeat(70));
    const version = speechContentVersion(text);
    let last = chunkKokoroSpeech("bookmark", text, 0, version)!;
    while (last.truncated)
      last = chunkKokoroSpeech("bookmark", text, last.range.end, version)!;
    await runSpeechPreparation(job(last.range.start, version));
    expect(mocks.infoLog).not.toHaveBeenCalledWith(
      expect.stringContaining("fully prepared"),
    );
    for (const [continuation] of mocks.enqueue.mock.calls) {
      expect(continuation.verify).toBe(true);
      await runSpeechPreparation({ ...job(), data: continuation });
    }
    expect(mocks.synthesize).toHaveBeenCalledOnce();
    expect(mocks.cacheStatus.mock.calls.map(([texts]) => texts.length)).toEqual(
      [24, 24, 22],
    );
    expect(mocks.infoLog).toHaveBeenCalledWith(
      expect.stringContaining("fully prepared"),
    );
  });

  it("retries instead of losing a repair job to its own idempotency key", async () => {
    mocks.html.mockResolvedValue("<p>Short article.</p>");
    mocks.cacheStatus.mockResolvedValueOnce([false]);
    await expect(
      runSpeechPreparation(job(0, speechContentVersion("Short article."))),
    ).rejects.toThrow("Speech cache did not retain generated audio");
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.infoLog).not.toHaveBeenCalledWith(
      expect.stringContaining("fully prepared"),
    );
  });

  it("does not report readiness when cache verification is unavailable", async () => {
    mocks.html.mockResolvedValue("<p>Short article.</p>");
    mocks.cacheStatus.mockRejectedValueOnce(new mocks.SpeechBusyError(5));
    await expect(runSpeechPreparation(job())).rejects.toMatchObject({
      name: "QueueRetryAfterError",
      delayMs: 5000,
    });
    expect(mocks.infoLog).not.toHaveBeenCalledWith(
      expect.stringContaining("fully prepared"),
    );
  });

  it("restarts preparation when the article changes", async () => {
    mocks.html.mockResolvedValue("<p>New text.</p>");
    await runSpeechPreparation({
      ...job(300, speechContentVersion("old text")),
      data: {
        ...job(300, speechContentVersion("old text")).data,
        verify: true,
      },
    });
    expect(mocks.synthesize).toHaveBeenCalledWith(
      "New text.",
      "kokoro:bf_emma",
      expect.anything(),
    );
  });

  it("defers busy work without consuming retry attempts or advancing the article", async () => {
    mocks.synthesize.mockRejectedValueOnce(new mocks.SpeechBusyError(30));
    await expect(runSpeechPreparation(job())).rejects.toMatchObject({
      name: "QueueRetryAfterError",
      delayMs: 30000,
    });
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it.each([
    undefined,
    { id: "bookmark", inLibrary: true, link: null },
    { id: "bookmark", inLibrary: true, archived: true, link: {} },
  ])("skips missing or archived articles", async (bookmark) => {
    mocks.find.mockResolvedValue(bookmark);
    await runSpeechPreparation(job());
    expect(mocks.synthesize).not.toHaveBeenCalled();
  });

  it("prepares unsaved (unread) RSS and daily articles too", async () => {
    mocks.html.mockResolvedValue("<p>Short article.</p>");
    mocks.find.mockResolvedValue({
      id: "bookmark",
      userId: "owner",
      inLibrary: false,
      archived: false,
      link: { htmlContent: "<p>Short article.</p>" },
    });
    await runSpeechPreparation(job());
    expect(mocks.synthesize).toHaveBeenCalledWith(
      "Short article.",
      "kokoro:bf_emma",
      expect.anything(),
    );
  });

  it("records verified progress and readiness on the durable row", async () => {
    mocks.html.mockResolvedValue("<p>Short article.</p>");
    await runSpeechPreparation(job());
    expect(mocks.insertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        bookmarkId: "bookmark",
        userId: "owner",
        verifiedThrough: Array.from("Short article.").length,
        totalCodepoints: Array.from("Short article.").length,
      }),
    );
    expect(mocks.infoLog).toHaveBeenCalledWith(
      expect.stringContaining("fully prepared"),
    );
  });

  it("revokes a previous ready state when verification finds evicted audio", async () => {
    mocks.html.mockResolvedValue("<p>Short article.</p>");
    await runSpeechPreparation(job());
    expect(
      mocks.insertConflict.mock.calls.at(-1)?.[0].set.verifiedThrough,
    ).toBe(14);
    mocks.cacheStatus.mockResolvedValueOnce([false]);
    await runSpeechPreparation(job());
    expect(
      mocks.insertConflict.mock.calls.at(-1)?.[0].set.verifiedThrough,
    ).toBe(0);
  });

  it("clears the progress row when the article has no read-aloud text", async () => {
    mocks.html.mockResolvedValue("<img src='x'>");
    mocks.find.mockResolvedValue({
      id: "bookmark",
      userId: "owner",
      inLibrary: true,
      link: { htmlContent: "<img src='x'>" },
    });
    await runSpeechPreparation(job());
    expect(mocks.deleteWhere).toHaveBeenCalledOnce();
    expect(mocks.synthesize).not.toHaveBeenCalled();
  });

  it("does no work when Kokoro is not configured or the job was aborted", async () => {
    mocks.config.speech.kokoroUrl = "";
    await prepareRecentSpeech();
    await runSpeechPreparation(job());
    expect(mocks.initial).not.toHaveBeenCalled();
    expect(mocks.synthesize).not.toHaveBeenCalled();
    mocks.config.speech.kokoroUrl = "http://kokoro:4320";
    const controller = new AbortController();
    controller.abort();
    await expect(
      runSpeechPreparation({ ...job(), abortSignal: controller.signal }),
    ).rejects.toThrow();
  });
});
