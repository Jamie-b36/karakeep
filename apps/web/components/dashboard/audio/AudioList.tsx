"use client";

import { format } from "date-fns";
import { CircleCheck, LoaderCircle, RefreshCcw } from "lucide-react";

import BookmarkCard from "@/components/dashboard/bookmarks/BookmarkCard";
import ActionConfirmingDialog from "@/components/ui/action-confirming-dialog";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/sonner";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTRPC } from "@karakeep/shared-react/trpc";
import AudioEmptyState from "./AudioEmptyState";
import { useTranslation } from "@/lib/i18n/client";

import type {
  ZBookmark,
  ZBookmarkTypeLink,
} from "@karakeep/shared/types/bookmarks";
import { BookmarkTypes } from "@karakeep/shared/types/bookmarks";
import type { ZSpeechAudioStatus } from "@karakeep/trpc/routers/speech";

function AudioStatusBadge({ audio }: { audio: ZSpeechAudioStatus }) {
  const { t } = useTranslation();
  const percent =
    audio.totalCodepoints > 0
      ? Math.min(
          100,
          Math.round((audio.verifiedCodepoints / audio.totalCodepoints) * 100),
        )
      : 0;
  const verifiedDate = format(audio.verifiedAt, "MMM d, h:mm a");
  const states = {
    ready: {
      icon: <CircleCheck size={18} className="text-green-600" />,
      message: t("audio.ready"),
      tooltip: t("audio.verified", { date: verifiedDate }),
    },
    preparing: {
      icon: <LoaderCircle size={18} className="animate-spin text-primary" />,
      message:
        percent > 0
          ? t("audio.progress", { percent })
          : t("preview.listen.buffering"),
      tooltip: t("audio.preparing"),
    },
    content_changed: {
      icon: <RefreshCcw size={18} className="text-secondary-foreground" />,
      message: t("audio.content_changed"),
      tooltip: t("audio.verified", { date: verifiedDate }),
    },
    unavailable: {
      icon: null,
      message: t("audio.unavailable"),
      tooltip: t("banners.no_audio.description"),
    },
  };
  const state = states[audio.state];
  return (
    <div
      className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground"
      title={state.tooltip}
    >
      {state.icon}
      {state.message}
      {audio.state !== "preparing" && (
        <span>{t("audio.verified", { date: verifiedDate })}</span>
      )}
    </div>
  );
}

export default function AudioList({
  items: initialItems,
}: {
  items: {
    bookmark: ZBookmark;
    audio: ZSpeechAudioStatus;
  }[];
}) {
  const api = useTRPC();
  const { data } = useQuery(
    api.speech.list.queryOptions(undefined, {
      initialData: { items: initialItems },
      refetchInterval: 30_000,
    }),
  );
  if (!data.items.length) return <AudioEmptyState />;
  return (
    <div className="grid grid-cols-1">
      {data.items.map(
        (item) =>
          isLinkItem(item) && (
            <div
              key={item.bookmark.id}
              className="mb-4 border border-border bg-card hover:shadow-lg hover:transition-shadow"
            >
              <BookmarkCard
                bookmark={{ ...item.bookmark, content: item.bookmark.content }}
                className="p-4"
              />
              <div className="flex flex-wrap items-center justify-between gap-2 px-4 pb-2">
                <AudioStatusBadge audio={item.audio} />
                <DeleteAudioButton bookmarkId={item.bookmark.id} />
              </div>
            </div>
          ),
      )}
    </div>
  );
}

function DeleteAudioButton({ bookmarkId }: { bookmarkId: string }) {
  const api = useTRPC();
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const remove = useMutation(
    api.speech.remove.mutationOptions({
      onSuccess: () => {
        toast({ description: t("audio.deleted") });
        void queryClient.invalidateQueries(api.speech.list.queryFilter());
      },
      onError: () =>
        toast({ description: t("audio.delete_error"), variant: "destructive" }),
    }),
  );
  return (
    <ActionConfirmingDialog
      title={t("audio.delete")}
      description={t("audio.delete_description")}
      actionButton={(close) => (
        <Button
          variant="destructive"
          disabled={remove.isPending}
          onClick={() =>
            remove.mutate({ bookmarkId }, { onSuccess: () => close(false) })
          }
        >
          {remove.isPending ? t("audio.deleting") : t("audio.delete")}
        </Button>
      )}
    >
      <Button variant="ghost" size="sm">
        {t("audio.delete")}
      </Button>
    </ActionConfirmingDialog>
  );
}

function isLinkItem(item: {
  bookmark: ZBookmark;
  audio: ZSpeechAudioStatus;
}): item is {
  bookmark: ZBookmarkTypeLink;
  audio: ZSpeechAudioStatus;
} {
  return item.bookmark.content.type === BookmarkTypes.LINK;
}
