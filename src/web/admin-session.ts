const adminSessionLock = 'vanillagame:admin-session';
let pending = Promise.resolve();

export async function changeAdminSession<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const run = () => {
    signal?.throwIfAborted();
    return work();
  };
  if (navigator.locks) return await navigator.locks.request(adminSessionLock, { signal }, run);

  // Keep operations ordered within this document where Web Locks are unavailable.
  const next = pending.then(run);
  pending = next.then(() => {}, () => {});
  return next;
}
