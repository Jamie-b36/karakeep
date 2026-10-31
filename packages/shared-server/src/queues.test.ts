import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  find: vi.fn(),
  config: { speech: { kokoroUrl: "", kokoroToken: "" } },
}));
vi.mock("@karakeep/shared/config", () => ({ default: mocks.config }));
vi.mock("@karakeep/db", () => ({
  db: { query: { bookmarks: { findFirst: mocks.find } } },
}));

import { enqueueSpeechPreparation, SpeechPreparationQueue } from "./queues";

beforeEach(() => {
  mocks.find.mockResolvedValue({
    createdAt: new Date(2000),
    userId: "owner",
    type: "link",
    inLibrary: true,
    archived: false,
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  mocks.find.mockReset();
  mocks.config.speech.kokoroUrl = "";
  mocks.config.speech.kokoroToken = "";
});

describe("enqueueSpeechPreparation", () => {
  it("does not enqueue when Kokoro is not configured", async () => {
    const enqueue = vi.spyOn(SpeechPreparationQueue, "enqueue");
    await enqueueSpeechPreparation("bookmark");
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("deduplicates whole-article starts with newest-first priority", async () => {
    mocks.config.speech.kokoroUrl = "http://kokoro:4320";
    mocks.config.speech.kokoroToken = "configured";
    const enqueue = vi
      .spyOn(SpeechPreparationQueue, "enqueue")
      .mockResolvedValue("job");
    await enqueueSpeechPreparation("bookmark", { groupId: "owner" });
    expect(enqueue).toHaveBeenCalledWith(
      { bookmarkId: "bookmark", start: 0 },
      {
        priority: -2000,
        groupId: "owner",
        idempotencyKey: "speech:kokoro-v3:bookmark:initial",
      },
    );
    mocks.find.mockResolvedValueOnce({
      createdAt: new Date(3000),
      userId: "owner",
      type: "link",
      inLibrary: true,
      archived: false,
    });
    await enqueueSpeechPreparation("newer");
    expect(enqueue.mock.calls[1]![1]!.priority).toBeLessThan(
      enqueue.mock.calls[0]![1]!.priority!,
    );
  });

  it.each([
    undefined,
    { inLibrary: false },
    { inLibrary: true, archived: true },
    { inLibrary: true, type: "text" },
  ])("skips articles outside the main library: %s", async (bookmark) => {
    mocks.config.speech.kokoroUrl = "http://kokoro:4320";
    mocks.config.speech.kokoroToken = "configured";
    mocks.find.mockResolvedValue(bookmark);
    const enqueue = vi
      .spyOn(SpeechPreparationQueue, "enqueue")
      .mockResolvedValue("job");
    await enqueueSpeechPreparation("bookmark");
    expect(enqueue).not.toHaveBeenCalled();
  });
});
