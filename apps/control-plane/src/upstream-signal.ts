export function upstreamAbortSignal(clientSignal?:AbortSignal,timeoutMs=120000):AbortSignal{
  const timeout=AbortSignal.timeout(timeoutMs);
  return clientSignal?AbortSignal.any([timeout,clientSignal]):timeout;
}
