"use client";

import { Volume2 } from "lucide-react";

import InfoTooltip from "@/components/ui/info-tooltip";
import { useTranslation } from "@/lib/i18n/client";

export default function AudioHeader() {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-3">
      <p className="text-2xl">
        <Volume2 size={28} className="mr-2 inline" />
        {t("common.audio")}
      </p>
      <InfoTooltip size={17} className="my-auto" variant="explain">
        <p>{t("banners.no_audio.description")}</p>
      </InfoTooltip>
    </div>
  );
}
