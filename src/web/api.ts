import { useEffect, useState } from 'react';

export async function api<T>(path: string, method = 'GET', body?: object): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new Error(typeof error?.message === 'string' ? error.message : '请求失败，请稍后重试。');
  }
  return response.json();
}

export function useQuery<T>(path: string) {
  const [state, setState] = useState<{ data?: T; error?: string }>({});
  useEffect(() => {
    let active = true;
    api<T>(path).then(
      (data) => { if (active) setState({ data }); },
      (error: unknown) => { if (active) setState({ error: errorText(error) }); },
    );
    return () => { active = false; };
  }, [path]);
  return state;
}

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : '请求失败，请稍后重试。';
}

export function useTask() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function run(work: () => Promise<string | void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      setNotice(await work() || '');
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  return { busy, error, notice, run };
}

export function field(data: FormData, name: string) {
  return String(data.get(name) ?? '');
}
