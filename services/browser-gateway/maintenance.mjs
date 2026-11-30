// A slow scan should postpone the next pass. Stop waits for every user of the
// artifact and metadata stores before the controller closes their handles.
export function startMaintenance(tasks, intervalMs) {
  let stopped = false;
  let running;
  function schedule() {
    const timer = setTimeout(() => {
      running = Promise.allSettled(tasks.map(task => Promise.resolve().then(task)))
        .then(() => { if (!stopped) timerHandle = schedule(); });
    }, intervalMs);
    timer.unref();
    return timer;
  }
  let timerHandle = schedule();
  return async () => {
    stopped = true;
    clearTimeout(timerHandle);
    await running;
  };
}
