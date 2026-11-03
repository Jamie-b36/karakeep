import type { Metadata } from "next";
import Bookmarks from "@/components/dashboard/bookmarks/Bookmarks";
import DailyReadingEmptyState from "@/components/dashboard/daily/DailyReadingEmptyState";
import DailyReadingHeader from "@/components/dashboard/daily/DailyReadingHeader";
import { useTranslation } from "@/lib/i18n/server";
import { DAILY_READING_TAG } from "@karakeep/shared/types/bookmarks";

export async function generateMetadata(): Promise<Metadata> {
  // oxlint-disable-next-line rules-of-hooks
  const { t } = await useTranslation();
  return {
    title: `${t("common.daily_reading")} | Karakeep`,
  };
}

export default async function DailyReadingPage() {
  return (
    <Bookmarks
      query={{ tagName: DAILY_READING_TAG }}
      showEditorCard={false}
      showDivider={true}
      header={<DailyReadingHeader />}
      emptyState={<DailyReadingEmptyState />}
    />
  );
}
