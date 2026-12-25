export class ApiError extends Error {
  constructor(public status: number, message: string, public details?: unknown) {
    super(message);
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { 'X-Requested-With': 'igauto' };
  const ws = currentWorkspaceId();
  if (ws) headers['X-Workspace'] = ws;
  let payload: BodyInit | undefined;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(url, { method, headers, body: payload, credentials: 'same-origin' });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    if (res.status === 401 && !url.startsWith('/api/auth')) window.dispatchEvent(new Event('igauto:unauthorized'));
    let msg = data?.error ?? `Request failed (${res.status})`;
    if (Array.isArray(data?.details) && data.details[0]?.message) {
      msg += ': ' + data.details.slice(0, 3).map((d: any) => `${(d.path ?? []).join('.')} ${d.message}`).join('; ');
    }
    throw new ApiError(res.status, msg, data?.details);
  }
  return data as T;
}

const v1 = (p: string) => `/api/v1${p}`;

/** Workspace picked in the app (agency users). Client logins ignore it on the server. */
export function currentWorkspaceId(): string {
  try {
    return localStorage.getItem('igauto.workspace') ?? '';
  } catch {
    return '';
  }
}

export function setCurrentWorkspaceId(id: string) {
  try {
    if (id) localStorage.setItem('igauto.workspace', id);
    else localStorage.removeItem('igauto.workspace');
  } catch {}
}

export const api = {
  get: <T = any>(p: string) => request<T>('GET', v1(p)),
  post: <T = any>(p: string, b?: unknown) => request<T>('POST', v1(p), b ?? {}),
  put: <T = any>(p: string, b?: unknown) => request<T>('PUT', v1(p), b ?? {}),
  patch: <T = any>(p: string, b?: unknown) => request<T>('PATCH', v1(p), b ?? {}),
  del: <T = any>(p: string) => request<T>('DELETE', v1(p)),
  upload: <T = any>(file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return request<T>('POST', v1('/uploads'), fd);
  },
  auth: {
    status: () => request<{ setup_required: boolean; setup_code_required?: boolean; user: any }>('GET', '/api/auth/status'),
    login: (email: string, password: string) => request('POST', '/api/auth/login', { email, password }),
    setup: (email: string, password: string, name: string, setup_code?: string) =>
      request('POST', '/api/auth/setup', { email, password, name, setup_code }),
    logout: () => request('POST', '/api/auth/logout', {}),
    changePassword: (current_password: string, new_password: string) => request('POST', '/api/auth/change-password', { current_password, new_password }),
  },
};

export function qs(params: Record<string, string | number | boolean | undefined | null>) {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') u.set(k, String(v));
  const s = u.toString();
  return s ? `?${s}` : '';
}

export function uid(prefix = '') {
  return prefix + Math.random().toString(36).slice(2, 9);
}

export function timeAgo(d: string | Date | null | undefined) {
  if (!d) return '—';
  const t = new Date(d).getTime();
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d ago`;
  return new Date(d).toLocaleDateString();
}

export function fmtDate(d: string | Date | null | undefined) {
  if (!d) return '—';
  return new Date(d).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export const TRIGGER_LABELS: Record<string, string> = {
  comment: 'Comment on post',
  live_comment: 'Comment on live',
  dm_keyword: 'DM keyword',
  story_reply: 'Story reply',
  story_mention: 'Story mention',
  default_reply: 'Default reply',
  welcome: 'Welcome message',
  ref_url: 'ig.me link',
  ice_breaker: 'Ice breaker',
};
