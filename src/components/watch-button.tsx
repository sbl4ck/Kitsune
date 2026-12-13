"use client";

import React from "react";
import { CirclePlay } from "lucide-react";
import { ROUTES } from "@/constants/routes";

import { usePathname } from "next/navigation";
import { ButtonLink } from "./common/button-link";
import { useAnimeProgress } from "@/hooks/use-watch-progress";
import { useGetAllEpisodes } from "@/query/get-all-episodes";
import { pickResumeTarget } from "@/lib/watch-progress";
import { formatSecondsToMMSS } from "@/lib/utils";

const WatchButton = () => {
  const pathName = usePathname();
  const animeId = pathName.split("/")[2];

  const { data: progressMap } = useAnimeProgress(animeId);
  const { data: episodes } = useGetAllEpisodes(animeId);
  const target = pickResumeTarget(
    progressMap,
    episodes?.episodes?.map((e) => e.number),
  );

  let label = "Start Watching";
  if (target) {
    label = target.resumeAt
      ? `Continue Ep ${target.episodeNumber} · ${formatSecondsToMMSS(target.resumeAt)}`
      : target.isNext
        ? `Watch Ep ${target.episodeNumber}`
        : `Continue Ep ${target.episodeNumber}`;
  }

  return (
    <ButtonLink
      href={
        target
          ? `${ROUTES.WATCH}?anime=${animeId}&ep=${target.episodeNumber}`
          : `${ROUTES.WATCH}?anime=${animeId}`
      }
      className="max-w-fit text-base"
      LeftIcon={CirclePlay}
      data-tv-autofocus=""
    >
      {label}
    </ButtonLink>
  );
};

export default WatchButton;
