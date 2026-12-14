"use client";

import {
  QueryClient,
  QueryClientProvider,
  environmentManager,
  useQuery,
} from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  useTransition,
} from "react";
import type { ReactNode } from "react";

import {
  activityPollDelay,
  hasNewPublicActivity,
  fetchPublicActivityHead,
} from "@/lib/github-activity-status";
import type { PublicActivityHead } from "@/lib/github-activity-types";

interface GitHubActivityLiveContextValue {
  feedRevision: string;
  orderingRevision: string;
  isRefreshing: boolean;
  latestAvailable: boolean;
  markLatestAvailable: () => void;
  refreshCompletion: number;
  refreshLatest: () => void;
}

const GitHubActivityLiveContext =
  createContext<GitHubActivityLiveContextValue | null>(null);

let browserQueryClient: QueryClient | undefined;

const getQueryClient = () => {
  if (environmentManager.isServer()) {
    return new QueryClient();
  }
  browserQueryClient ??= new QueryClient();
  return browserQueryClient;
};

export function useGitHubActivityLive() {
  const context = use(GitHubActivityLiveContext);
  if (context === null) {
    throw new Error("GitHub activity live context is unavailable.");
  }
  return context;
}

export const GitHubActivityLiveProvider = ({
  children,
  feedRevision,
  orderingRevision,
}: Readonly<{
  children: ReactNode;
  feedRevision: string;
  orderingRevision: string;
}>) => {
  const router = useRouter();
  const queryClient = getQueryClient();
  const previousFeedRevision = useRef(feedRevision);
  const previousOrderingRevision = useRef(orderingRevision);
  const refreshRequested = useRef(false);
  const [isRefreshing, startRefresh] = useTransition();
  const [latestAvailable, setLatestAvailable] = useState(false);
  const [refreshCompletion, setRefreshCompletion] = useState(0);

  useEffect(() => {
    if (
      previousFeedRevision.current === feedRevision &&
      previousOrderingRevision.current === orderingRevision
    ) {
      return;
    }
    previousFeedRevision.current = feedRevision;
    previousOrderingRevision.current = orderingRevision;
    setLatestAvailable(false);
    if (refreshRequested.current) {
      refreshRequested.current = false;
      setRefreshCompletion((current) => current + 1);
    }
  }, [feedRevision, orderingRevision]);

  const markLatestAvailable = useCallback(() => {
    setLatestAvailable(true);
  }, []);

  const refreshLatest = useCallback(() => {
    refreshRequested.current = true;
    startRefresh(() => {
      router.refresh();
    });
  }, [router]);

  const value = useMemo(
    () => ({
      feedRevision,
      orderingRevision,
      isRefreshing,
      latestAvailable,
      markLatestAvailable,
      refreshCompletion,
      refreshLatest,
    }),
    [
      feedRevision,
      orderingRevision,
      isRefreshing,
      latestAvailable,
      markLatestAvailable,
      refreshCompletion,
      refreshLatest,
    ]
  );

  return (
    <QueryClientProvider client={queryClient}>
      <GitHubActivityLiveContext value={value}>
        {children}
      </GitHubActivityLiveContext>
    </QueryClientProvider>
  );
};

export const GitHubActivityStatus = ({
  initialHead,
}: Readonly<{ initialHead: PublicActivityHead }>) => {
  const {
    feedRevision,
    orderingRevision,
    isRefreshing,
    latestAvailable,
    markLatestAvailable,
    refreshCompletion,
    refreshLatest,
  } = useGitHubActivityLive();
  const status = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(false);
  useEffect(() => {
    const target = status.current;
    let observer: IntersectionObserver | undefined;
    if (typeof IntersectionObserver === "undefined") {
      setInView(true);
    } else if (target !== null) {
      observer = new IntersectionObserver(([entry]) => {
        setInView(entry.isIntersecting);
      });
      observer.observe(target.closest("#timeline") ?? target);
    }
    return () => {
      observer?.disconnect();
    };
  }, []);
  const { data: head, dataUpdatedAt } = useQuery({
    queryKey: ["github-activity-head", initialHead.revision],
    initialData: initialHead,
    staleTime: Infinity,
    enabled: inView && !latestAvailable && !isRefreshing,
    refetchInterval: ({ state }) =>
      activityPollDelay(
        state.data?.summarizing ?? initialHead.summarizing,
        state.dataUpdateCount + state.errorUpdateCount
      ),
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
    queryFn: async ({ signal }) =>
      await fetchPublicActivityHead(initialHead, signal),
  });

  const onPoll = useEffectEvent(() => {
    // Keep the reader’s place until they choose to refresh.
    if (hasNewPublicActivity(head, feedRevision, orderingRevision)) {
      markLatestAvailable();
    }
  });

  useEffect(() => {
    if (dataUpdatedAt > 0) {
      onPoll();
    }
  }, [dataUpdatedAt]);

  return (
    <div id="github-activity-status" ref={status}>
      <button
        className="site-text-link text-muted-foreground hover:text-foreground focus-visible:outline-ring inline-flex min-h-11 w-24 items-center justify-end gap-1.5 rounded-sm text-sm hover:underline focus-visible:outline-2 focus-visible:outline-offset-4 disabled:pointer-events-none disabled:opacity-50"
        style={{ visibility: latestAvailable ? "visible" : "hidden" }}
        disabled={isRefreshing}
        onClick={refreshLatest}
        type="button"
      >
        {isRefreshing ? "Refreshing…" : "Refresh work"}
      </button>
      <p aria-live="polite" className="sr-only" role="status">
        {latestAvailable
          ? "New work is available."
          : refreshCompletion > 0
            ? "Latest work is shown."
            : ""}
      </p>
    </div>
  );
};
