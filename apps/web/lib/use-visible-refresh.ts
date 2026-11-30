import { useCallback, useEffect, useRef } from "react";
import { pollWhileVisible } from "./poll-while-visible";

export function useVisibleRefresh(read: (signal: AbortSignal) => Promise<void>, delay: number) {
  const latest = useRef<AbortController | null>(null);
  const refresh = useCallback(async (pollSignal?: AbortSignal) => {
    latest.current?.abort();
    const request = new AbortController();
    latest.current = request;
    const signal = pollSignal ? AbortSignal.any([pollSignal, request.signal]) : request.signal;
    try { await read(signal); }
    finally { if (latest.current === request) latest.current = null; }
  }, [read]);
  useEffect(() => {
    const stop = pollWhileVisible(refresh, delay);
    return () => { stop(); latest.current?.abort(); };
  }, [delay, refresh]);
  return refresh;
}
