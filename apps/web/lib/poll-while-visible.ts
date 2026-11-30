// Start immediately on reveal. Schedule the next poll only after the current read settles.
export function pollWhileVisible(read: (signal: AbortSignal) => Promise<void>, delay: number) {
  let controller: AbortController;
  let timer: ReturnType<typeof setTimeout>;
  function stop() {
    clearTimeout(timer);
    controller?.abort();
  }
  async function poll() {
    const request = new AbortController();
    controller = request;
    try {
      await read(request.signal);
    } finally {
      if (!request.signal.aborted) timer = setTimeout(poll, delay);
    }
  }
  function updateVisibility() {
    stop();
    if (!document.hidden) void poll();
  }
  document.addEventListener("visibilitychange", updateVisibility);
  updateVisibility();
  return () => {
    document.removeEventListener("visibilitychange", updateVisibility);
    stop();
  };
}
