import type { APIRoute } from "astro";
import { ApiError, listEvents } from "../../lib/api";
import { ErrorType, classifyUpstream, getErrorState } from "../../lib/errors";
import type { Network, UnreachableReason } from "../../lib/types";

export interface RecentEventsResponse {
  status: "ok" | "api_unreachable";
  events: Awaited<ReturnType<typeof listEvents>>["events"];
  reason?: UnreachableReason;
  message?: string;
}

const jsonHeaders = {
  "Content-Type": "application/json",
  "Cache-Control": "public, max-age=10, s-maxage=10",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: jsonHeaders });
}

export const GET: APIRoute = async ({ url }) => {
  const rawNetwork = url.searchParams.get("network");
  const network: Network = rawNetwork === "mainnet" ? "mainnet" : "testnet";

  try {
    const result = await listEvents({ limit: 10, network });
    return json({
      status: "ok",
      events: result.events,
    } satisfies RecentEventsResponse);
  } catch (err) {
    if (!(err instanceof ApiError)) {
      return json({
        status: "api_unreachable",
        events: [],
        reason: "network",
        message: getErrorState(ErrorType.UNREACHABLE).message,
      } satisfies RecentEventsResponse, 502);
    }

    const { status, code } = err;
    let reason: UnreachableReason = "down";
    if (status === 429 || code === "RATE_LIMITED") reason = "rate_limited";
    else if (status === 401 || status === 403 || code === "UNAUTHORIZED")
      reason = "unauthorized";
    else if (status === 0 || code === "NETWORK") reason = "network";

    const httpStatus =
      reason === "rate_limited" ? 429 : reason === "unauthorized" ? status : 502;

    return json(
      {
        status: "api_unreachable",
        events: [],
        reason,
        message: getErrorState(classifyUpstream(status).type).message,
      } satisfies RecentEventsResponse,
      httpStatus,
    );
  }
};
