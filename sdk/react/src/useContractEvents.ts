import { useEffect, useReducer, useRef } from "react";
import type { PaginatedEvents, QueryEventsParams, SorobanEvent } from "@trident-indexer/sdk";
import { useTridentClient } from "./context.js";

export interface UseContractEventsParams extends QueryEventsParams {
  /** Refresh interval in milliseconds. Default: no auto-refresh. */
  refreshInterval?: number;
}

export interface UseContractEventsResult {
  events: SorobanEvent[];
  cursor: string | null;
  hasMore: boolean;
  isLoading: boolean;
  error: Error | null;
  /** Manually trigger a re-fetch. */
  refresh: () => void;
}

type State = {
  events: SorobanEvent[];
  cursor: string | null;
  hasMore: boolean;
  isLoading: boolean;
  error: Error | null;
  fetchKey: number;
};

type Action =
  | { type: "FETCH_START" }
  | { type: "FETCH_SUCCESS"; payload: PaginatedEvents }
  | { type: "FETCH_ERROR"; error: Error }
  | { type: "RESET" }
  | { type: "REFRESH" };

const initialState: State = {
  events: [],
  cursor: null,
  hasMore: false,
  isLoading: true,
  error: null,
  fetchKey: 0,
};

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case "FETCH_START":
      return { ...state, isLoading: true, error: null };
    case "FETCH_SUCCESS":
      return {
        ...state,
        isLoading: false,
        events: action.payload.events,
        cursor: action.payload.cursor,
        hasMore: action.payload.hasMore,
      };
    case "FETCH_ERROR":
      return { ...state, isLoading: false, error: action.error };
    case "RESET":
      // New query: drop the previous query's events, cursor and error so they
      // are never shown (or paged from) under the new params. fetchKey is kept
      // so a pending manual refresh is not lost.
      return { ...initialState, fetchKey: state.fetchKey };
    case "REFRESH":
      return { ...state, fetchKey: state.fetchKey + 1 };
  }
}

/**
 * Stable identity for a query: the params that are sent to the API, with keys
 * sorted so `{a, b}` and `{b, a}` are the same query. Undefined values are
 * dropped, matching what is sent.
 */
function queryKeyOf(params: QueryEventsParams): string {
  const entries = Object.entries(params)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(entries);
}

export function useContractEvents(
  params: UseContractEventsParams,
): UseContractEventsResult {
  const client = useTridentClient();
  const [state, dispatch] = useReducer(reducer, initialState);
  const { refreshInterval, ...queryParams } = params;
  const queryKey = queryKeyOf(queryParams);
  const lastQueryKeyRef = useRef<string | null>(null);

  // Re-runs whenever the query, the polling interval, the client or a manual
  // refresh changes. Each run has its own `cancelled` flag, so a slow response
  // for a previous query can never overwrite the current one.
  useEffect(() => {
    let cancelled = false;
    const query = Object.fromEntries(JSON.parse(queryKey) as [string, unknown][]) as QueryEventsParams;

    if (lastQueryKeyRef.current !== null && lastQueryKeyRef.current !== queryKey) {
      dispatch({ type: "RESET" });
    }
    lastQueryKeyRef.current = queryKey;

    async function fetchEvents() {
      dispatch({ type: "FETCH_START" });
      try {
        const result = await client.queryEvents(query);
        if (!cancelled) {
          dispatch({ type: "FETCH_SUCCESS", payload: result });
        }
      } catch (err) {
        if (!cancelled) {
          dispatch({
            type: "FETCH_ERROR",
            error: err instanceof Error ? err : new Error(String(err)),
          });
        }
      }
    }

    fetchEvents();

    const timer =
      refreshInterval && refreshInterval > 0 ? setInterval(fetchEvents, refreshInterval) : undefined;

    return () => {
      cancelled = true;
      if (timer !== undefined) clearInterval(timer);
    };
  }, [client, queryKey, refreshInterval, state.fetchKey]);

  return {
    events: state.events,
    cursor: state.cursor,
    hasMore: state.hasMore,
    isLoading: state.isLoading,
    error: state.error,
    refresh: () => dispatch({ type: "REFRESH" }),
  };
}
