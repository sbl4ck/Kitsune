import { QueryClient } from "@tanstack/react-query";

export function makeServerQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { staleTime: 1000 * 60 * 5, retry: false },
    },
  });
}

type PrefetchTask = {
  queryKey: readonly unknown[];
  queryFn: () => Promise<unknown>;
};

/**
 * Prefetch queries on the server, but never hold the page hostage: whatever has
 * resolved when the deadline passes is sent with the HTML, and anything still
 * pending is simply fetched by the browser as before.
 */
export async function prefetchWithDeadline(
  queryClient: QueryClient,
  tasks: PrefetchTask[],
  deadlineMs = 2500,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, deadlineMs);
  });
  await Promise.race([
    Promise.allSettled(tasks.map((task) => queryClient.prefetchQuery(task))),
    deadline,
  ]);
  clearTimeout(timer);
}
