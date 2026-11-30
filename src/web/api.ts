import { useCallback, useEffect, useState } from 'react';

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(message: string, code: string, status: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export async function api<T>(path: string, method = 'GET', body?: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method,
    signal,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new ApiError(
      typeof error?.message === 'string' ? error.message : '请求失败，请稍后重试。',
      typeof error?.code === 'string' ? error.code : '',
      response.status,
    );
  }
  return response.json();
}

export function useQuery<T>(path: string, requestData = api<T>) {
  const [state, setState] = useState<{ data?: T; error?: string; loading: boolean }>({ loading: true });
  const [request, setRequest] = useState(0);
  const reload = useCallback(() => {
    setState((current) => ({ data: current.data, loading: true }));
    setRequest((previous) => previous + 1);
  }, []);
  useEffect(() => {
    let active = true;
    requestData(path).then(
      (data) => { if (active) setState({ data, loading: false }); },
      (error: unknown) => { if (active) setState({ error: errorText(error), loading: false }); },
    );
    return () => { active = false; };
  }, [path, request, requestData]);
  return { ...state, reload };
}

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : '请求失败，请稍后重试。';
}

export type FeedbackContent = string | { text: string };

export function useTask() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FeedbackContent>('');
  const [notice, setNotice] = useState<FeedbackContent>('');
  const clear = useCallback(() => {
    setError('');
    setNotice('');
  }, []);

  async function run(work: () => Promise<string | void>) {
    if (busy) return;
    setBusy(true);
    clear();
    try {
      const text = await work();
      if (text) setNotice({ text });
    } catch (failure) {
      setError({ text: errorText(failure) });
    } finally {
      setBusy(false);
    }
  }

  return { busy, error, notice, run, clear };
}

export function field(data: FormData, name: string) {
  return String(data.get(name) ?? '');
}
