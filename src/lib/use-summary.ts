"use client";

import { useCallback, useEffect, useState } from "react";
import type { SummaryPayload } from "./summary";

// One request per page view, shared by the shell's status card and the page itself.
let pending: Promise<SummaryPayload> | null = null;

// A stalled request would otherwise hold every page that shares it on the skeleton
// until a full reload, so each attempt is bounded and one retry is made before the
// page shows its error state.
const ATTEMPT_TIMEOUT_MS = 15_000;

async function requestSummary(): Promise<SummaryPayload> {
  const response = await fetch("/api/summary", { cache: "no-store", signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS) });
  if (!response.ok) throw new Error("Summary request failed");
  return response.json() as Promise<SummaryPayload>;
}

function fetchSummary(force = false) {
  if (!pending || force) {
    const attempt = requestSummary().catch(() => requestSummary());
    pending = attempt;
    attempt.catch(() => { if (pending === attempt) pending = null; });
  }
  return pending;
}

export function useSummary() {
  const [data, setData] = useState<SummaryPayload | null>(null);
  const [failed, setFailed] = useState(false);
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    let active = true;
    fetchSummary().then((payload) => { if (active) setData(payload); }).catch(() => { if (active) { setFailed(true); setOffline(!navigator.onLine); } });
    return () => { active = false; };
  }, []);
  const retry = useCallback(() => {
    setFailed(false);
    fetchSummary(true).then((payload) => { setData(payload); setOffline(false); }).catch(() => { setFailed(true); setOffline(!navigator.onLine); });
  }, []);
  return { data, failed, offline, retry };
}
