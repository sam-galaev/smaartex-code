export async function waitForWorker(container, signal, timeoutMs) {
  signal?.throwIfAborted();
  await container.start();
  // An abort during start can precede the point where Docker accepts kill.
  const kill = () => void container.kill({signal:'SIGKILL'}).catch(() => {});
  signal?.addEventListener('abort', kill, {once:true});
  const timer = setTimeout(kill, timeoutMs);
  timer.unref();
  try {
    if (signal?.aborted) kill();
    const result = await container.wait();
    signal?.throwIfAborted();
    return result;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', kill);
  }
}
