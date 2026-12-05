import { dehydrate, HydrationBoundary } from "@tanstack/react-query";
import {
  fetchPopular,
  fetchRecent,
  fetchSpotlight,
  fetchTrending,
  fetchUpcoming,
} from "@/lib/anilist";
import { makeServerQueryClient, prefetchWithDeadline } from "@/lib/server-prefetch";
import { GET_SPOTLIGHT_ANIME } from "@/query/get-spotlight-anime";
import { GET_RECENT_ANIME } from "@/query/get-recent-anime";
import { GET_POPULAR_ANIME } from "@/query/get-popular-anime";
import { GET_TRENDING_ANIME } from "@/query/get-trending-anime";
import { GET_UPCOMING_ANIME } from "@/query/get-upcoming-anime";
import HomeClient from "./home-client";

// Rendered on the server and cached for 5 minutes (ISR): visitors get HTML that
// already contains the home page data instead of a wall of skeletons.
export const revalidate = 300;

export default async function Home() {
  const queryClient = makeServerQueryClient();

  // Keys and payloads must match the client hooks in src/query/*.
  await prefetchWithDeadline(queryClient, [
    {
      queryKey: [GET_SPOTLIGHT_ANIME],
      queryFn: async () => (await fetchSpotlight()).results,
    },
    { queryKey: [GET_RECENT_ANIME, 1, 20], queryFn: () => fetchRecent(1, 20) },
    { queryKey: [GET_RECENT_ANIME, 1, 14], queryFn: () => fetchRecent(1, 14) },
    { queryKey: [GET_POPULAR_ANIME, 1, 20], queryFn: () => fetchPopular(1, 20) },
    { queryKey: [GET_TRENDING_ANIME, 1, 14], queryFn: () => fetchTrending(1, 14) },
    { queryKey: [GET_UPCOMING_ANIME, 1, 14], queryFn: () => fetchUpcoming(1, 14) },
  ]);

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <HomeClient />
    </HydrationBoundary>
  );
}
