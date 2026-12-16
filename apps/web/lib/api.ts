import { API_URL } from './env';

/** A failed API call. `code` is the API's own error code; screens switch on it, never on the message. */
export class ApiFailure extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) { super(message); }
}

let csrf = '';
export const setCsrf = (t: string) => { csrf = t; };

export async function api<T>(path: string, init: { method?: string; body?: unknown; bytes?: Blob } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (csrf) headers['x-tribunal-csrf'] = csrf;
  if (init.bytes) headers['content-type'] = 'application/octet-stream';
  else if (init.body !== undefined) headers['content-type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(API_URL + path, {
      method: init.method ?? 'GET', headers, credentials: 'include',
      body: init.bytes ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined),
    });
  } catch {
    throw new ApiFailure(0, 'offline', 'Can’t reach Tribunal');
  }
  const text = await res.text();
  let json: unknown = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* a proxy's HTML error page */ }
  if (!res.ok) {
    const e = json as { error?: string; message?: string } | null;
    throw new ApiFailure(res.status, e?.error ?? 'internal', e?.message ?? `Request failed (${res.status})`);
  }
  return json as T;
}
