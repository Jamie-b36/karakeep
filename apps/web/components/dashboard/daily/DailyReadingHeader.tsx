"use client";

import { CalendarDays } from "lucide-react";

import InfoTooltip from "@/components/ui/info-tooltip";
import { useTranslation } from "@/lib/i18n/client";

export default function DailyReadingHeader() {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-3">
      <p className="text-2xl">
        <CalendarDays size={28} className="mr-2 inline" />
        {t("common.daily_reading")}
      </p>
      <InfoTooltip size={17} className="my-auto" variant="explain">
        <p>{t("banners.daily_reading_tooltip.description")}</p>
      </InfoTooltip>
    </div>
  );
}
