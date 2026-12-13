export function signalTimeout(ms) {
  if (typeof globalThis.AbortSignal?.timeout === 'function') return AbortSignal.timeout(ms);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' })), ms);
  timer.unref?.();
  controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  return controller.signal;
}

export function signalAny(signals) {
  const list = [...signals].filter(Boolean);
  if (list.length <= 1) return list[0];
  if (typeof globalThis.AbortSignal?.any === 'function') return AbortSignal.any(list);
  const controller = new AbortController();
  const aborted = list.find(signal => signal.aborted);
  if (aborted) controller.abort(aborted.reason);
  else {
    const onAbort = event => {
      for (const signal of list) signal.removeEventListener('abort', onAbort);
      controller.abort(event.target.reason);
    };
    for (const signal of list) signal.addEventListener('abort', onAbort, { once: true });
  }
  return controller.signal;
}
