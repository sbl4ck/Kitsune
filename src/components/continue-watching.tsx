"use client";

import React from "react";
import Container from "./container";
import AnimeCard from "./anime-card";
import { ROUTES } from "@/constants/routes";
import BlurFade from "./ui/blur-fade";
import { History } from "lucide-react";
import { useContinueWatching } from "@/hooks/use-watch-progress";
import { pickResumeTarget } from "@/lib/watch-progress";

type Props = {
  loading: boolean;
};

/**
 * "Continue Watching" row, driven by the `watch_progress` collection (or the
 * local mirror for guests). Unfinished episodes resume in place; finished ones
 * jump to the next episode.
 */
const ContinueWatching = (props: Props) => {
  const { data: items, isLoading } = useContinueWatching(14);

  if (props.loading || (isLoading && !items)) return <LoadingSkeleton />;
  if (!items?.length) return null;

  return (
    <Container className="flex flex-col gap-5 py-10 items-center lg:items-start">
      <div className="flex items-center gap-2">
        <History />
        <h5 className="text-2xl font-bold">Continue Watching</h5>
      </div>
      <div className="grid lg:grid-cols-5 grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-6 2xl:grid-cols-7 w-full gap-5 content-center">
        {items.map((item, idx) => {
          const target = pickResumeTarget([item]);
          const ep = target?.episodeNumber ?? item.episodeNumber;
          return (
            <BlurFade key={item.animeId} delay={idx * 0.05} inView>
              <AnimeCard
                title={item.animeTitle || "Anime"}
                poster={item.poster || ""}
                className="self-center justify-self-center"
                href={`${ROUTES.WATCH}?anime=${item.animeId}&ep=${ep}`}
                watchDetail={{
                  id: item.id ?? item.animeId,
                  episodeNumber: target?.isNext ? ep : item.episodeNumber,
                  current: target?.isNext ? 0 : item.current,
                  timestamp: target?.isNext ? 0 : item.duration,
                  created: item.updated,
                }}
                watchLabel={target?.isNext ? `Up next · Episode ${ep}` : undefined}
              />
            </BlurFade>
          );
        })}
      </div>
    </Container>
  );
};

const LoadingSkeleton = () => {
  return (
    <Container className="flex flex-col gap-5 py-10 items-center lg:items-start z-20 ">
      <div className="h-10 w-[15.625rem] animate-pulse bg-slate-700"></div>
      <div className="grid lg:grid-cols-5 grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-6 2xl:grid-cols-7 w-full gap-5 content-center">
        {Array.from({ length: 7 }).map((_, idx) => (
          <div
            key={idx}
            className="rounded-xl h-[15.625rem] min-w-[10.625rem] max-w-[12.625rem] md:h-[18.75rem] md:max-w-[12.5rem] animate-pulse bg-slate-700"
          ></div>
        ))}
      </div>
    </Container>
  );
};

export default ContinueWatching;
