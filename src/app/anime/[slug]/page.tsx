import type { Metadata } from "next";
import { dehydrate, HydrationBoundary } from "@tanstack/react-query";
import { fetchAnimeInfo } from "@/lib/anilist";
import { makeServerQueryClient, prefetchWithDeadline } from "@/lib/server-prefetch";
import {
  animeDetailsQueryKey,
  transformAnimeDetails,
} from "@/query/get-anime-details";
import AnimeDetailsClient from "./anime-details-client";

// Cache each rendered anime page for 30 minutes (on-demand ISR).
export const revalidate = 1800;

export function generateStaticParams() {
  return [];
}

type Props = { params: Promise<{ slug: string }> };

function stripHtml(text: string) {
  return text.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const media = await fetchAnimeInfo(Number(slug)).catch(() => null);
  if (!media) return {};
  const title = media.title.english || media.title.romaji || "Anime";
  const description = stripHtml(media.description || "").slice(0, 200);
  const image = media.bannerImage || media.coverImage.extraLarge || undefined;
  return {
    title: `${title} | Kitsune`,
    description,
    openGraph: {
      title,
      description,
      images: image ? [image] : undefined,
    },
  };
}

export default async function Page({ params }: Props) {
  const { slug } = await params;
  const queryClient = makeServerQueryClient();
  const id = Number(slug);

  if (Number.isFinite(id) && id > 0) {
    await prefetchWithDeadline(queryClient, [
      {
        queryKey: animeDetailsQueryKey(slug),
        queryFn: async () => {
          const media = await fetchAnimeInfo(id);
          if (!media) throw new Error("Anime not found");
          return transformAnimeDetails(media);
        },
      },
    ]);
  }

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <AnimeDetailsClient />
    </HydrationBoundary>
  );
}
