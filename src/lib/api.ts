// Minimal fetch-based client with the small slice of the axios API the app used
// (`api.get(url, { params })` / `api.post(url, body)` resolving to `{ data }`).
// Dropping axios removes ~14 kB gzipped from every page bundle.

type Params = Record<string, string | number | boolean | null | undefined>;

interface RequestOptions {
  params?: Params;
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

export class ApiError extends Error {
  status: number;
  data: unknown;
  constructor(status: number, message: string, data: unknown) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

const BASE_URL = "/api";

function buildUrl(path: string, params?: Params): string {
  const isAbsolute = /^https?:\/\//i.test(path);
  let url = isAbsolute
    ? path
    : `${BASE_URL}${path.startsWith("/") ? path : `/${path}`}`;
  if (params) {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null) continue;
      search.append(key, String(value));
    }
    const qs = search.toString();
    if (qs) url += (url.includes("?") ? "&" : "?") + qs;
  }
  return url;
}

async function parseBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function request<T>(
  method: "GET" | "POST",
  path: string,
  body: unknown,
  options: RequestOptions = {},
): Promise<{ data: T; status: number }> {
  const res = await fetch(buildUrl(path, options.params), {
    method,
    signal: options.signal,
    headers: {
      Accept: "application/json",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await parseBody(res);
  if (!res.ok) {
    throw new ApiError(res.status, `Request failed with status ${res.status}`, data);
  }
  return { data: data as T, status: res.status };
}

export const api = {
  get<T = any>(path: string, options?: RequestOptions) {
    return request<T>("GET", path, undefined, options);
  },
  post<T = any>(path: string, body?: unknown, options?: RequestOptions) {
    return request<T>("POST", path, body, options);
  },
};
