import type { Metadata } from "next";
import { Separator } from "@/components/ui/separator";
import AudioHeader from "@/components/dashboard/audio/AudioHeader";
import AudioList from "@/components/dashboard/audio/AudioList";
import { api } from "@/server/api/client";
import { useTranslation } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  // oxlint-disable-next-line rules-of-hooks
  const { t } = await useTranslation();
  return {
    title: `${t("common.audio")} | Karakeep`,
  };
}

export default async function AudioPage() {
  const audioList = await api.speech.list();

  return (
    <div className="flex flex-col gap-3">
      <AudioHeader />
      <Separator />
      <AudioList items={audioList.items} />
    </div>
  );
}
