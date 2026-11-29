import { useCallback, useEffect, useRef, useState } from 'react';
import type { Player, Session } from '../shared/platform.ts';
import { api, errorText } from './api.ts';

const sessionKey = 'vanillagame:session';

export async function changeSession<T>(work: () => Promise<T>): Promise<T> {
  return navigator.locks ? await navigator.locks.request(sessionKey, work) : work();
}

function announceSession() {
  try {
    localStorage.setItem(sessionKey, crypto.randomUUID());
  } catch {
    // Returning to a tab also refreshes the session when storage is unavailable.
  }
}

export function useAppSession() {
  const [player, setPlayer] = useState<Player | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const revision = useRef(0);
  const pending = useRef<Promise<void> | null>(null);

  const refresh = useCallback(() => {
    if (pending.current) return pending.current;
    const current = revision.current;
    const task = changeSession(async () => {
      const { player } = await api<Session>('/session');
      if (player) return player;
      // Stop showing the previous account while a replacement guest is created.
      if (revision.current === current) setPlayer(null);
      return (await api<Session>('/auth/guest', 'POST', {})).player;
    }).then((next) => {
      if (revision.current !== current) return;
      setPlayer(next);
      setError('');
    }).catch((failure: unknown) => {
      if (revision.current === current) setError(errorText(failure));
    }).finally(() => {
      pending.current = null;
      if (revision.current === current) setLoading(false);
    });
    pending.current = task;
    return task;
  }, []);

  const onPlayer = useCallback((next: Player | null) => {
    revision.current++;
    setPlayer(next);
    setError('');
    setLoading(!next);
    announceSession();
    if (!next) {
      const preceding = pending.current ?? Promise.resolve();
      void preceding.then(refresh);
    }
  }, [refresh]);

  useEffect(() => {
    void refresh();
    function refreshAfterPending() {
      if (pending.current) void pending.current.then(refresh);
      else void refresh();
    }
    function onStorage(event: StorageEvent) {
      if (event.key === sessionKey) refreshAfterPending();
    }
    function onVisible() {
      if (document.visibilityState === 'visible') refreshAfterPending();
    }
    window.addEventListener('storage', onStorage);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('storage', onStorage);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refresh]);

  function retry() {
    setLoading(true);
    setError('');
    void refresh();
  }

  return { player, loading, error, onPlayer, retry };
}
