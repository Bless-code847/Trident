/**
 * Run `fn` every `ms` while the tab is visible. Polling pauses while the tab
 * is hidden; when it becomes visible again `fn` runs immediately and the
 * interval resumes. Returns a function that stops polling for good.
 */
export function pollWhileVisible(fn: () => void, ms: number): () => void {
  let id: ReturnType<typeof setInterval> | undefined;

  const start = () => {
    if (id !== undefined) return;
    fn();
    id = setInterval(fn, ms);
  };
  const stop = () => {
    if (id === undefined) return;
    clearInterval(id);
    id = undefined;
  };
  const onVisibility = () => (document.hidden ? stop() : start());

  document.addEventListener('visibilitychange', onVisibility);
  if (!document.hidden) start();

  return () => {
    stop();
    document.removeEventListener('visibilitychange', onVisibility);
  };
}
