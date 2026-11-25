export type ApiErrorDetails = Record<string, unknown>;

export class ApiError extends Error {
  status: number;
  details?: ApiErrorDetails;
  /** Stable machine-readable code (e.g. QUIZ_MAX_ATTEMPTS); the UI translates it, `message` stays English. */
  code?: string;
  params?: Record<string, string | number>;

  constructor(message: string, status: number, details?: ApiErrorDetails, code?: string, params?: Record<string, string | number>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.details = details;
    this.code = code;
    this.params = params;
  }
}

export interface RequestOptions extends RequestInit {
  params?: Record<string, string | number | boolean | undefined | null>;
}

// Same-origin by default: Next.js proxies /api/v1/* to the API (see next.config.ts), so the
// httpOnly session cookie travels automatically. NEXT_PUBLIC_API_URL is only for talking to an
// API on another origin, which then needs a matching CORS_ORIGINS entry.
const getBaseUrl = (): string => {
  if (typeof process !== 'undefined' && process.env?.NEXT_PUBLIC_API_URL) {
    return process.env.NEXT_PUBLIC_API_URL.replace(/\/+$/, '');
  }
  return '';
};

export async function apiClient<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const baseUrl = getBaseUrl();
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;

  let urlString = `${baseUrl}${normalizedPath}`;
  if (options.params) {
    const searchParams = new URLSearchParams();
    Object.entries(options.params).forEach(([key, value]) => {
      if (value !== undefined && value !== null) {
        searchParams.append(key, String(value));
      }
    });
    const queryString = searchParams.toString();
    if (queryString) {
      urlString += (urlString.includes('?') ? '&' : '?') + queryString;
    }
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    ...(options.headers as Record<string, string>),
  };

  const fetchOptions: RequestInit = {
    credentials: 'include',
    ...options,
    headers,
  };

  const response = await fetch(urlString, fetchOptions);

  if (!response.ok) {
    let errorMessage = `HTTP error ${response.status}: ${response.statusText}`;
    let errorDetails: ApiErrorDetails | undefined;
    let errorCode: string | undefined;
    let errorParams: Record<string, string | number> | undefined;

    try {
      const errorJson = (await response.json()) as {
        error?: string;
        message?: string;
        details?: unknown;
        code?: unknown;
        params?: unknown;
      } | null;
      if (errorJson) {
        errorMessage = errorJson.error || errorJson.message || errorMessage;
        if (typeof errorJson.code === 'string') errorCode = errorJson.code;
        if (typeof errorJson.params === 'object' && errorJson.params !== null && !Array.isArray(errorJson.params)) {
          errorParams = errorJson.params as Record<string, string | number>;
        }
        const raw = errorJson.details ?? errorJson;
        if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
          errorDetails = raw as ApiErrorDetails;
        } else if (raw !== undefined) {
          errorDetails = { value: raw };
        }
      }
    } catch {
      try {
        const text = await response.text();
        if (text) errorMessage = text;
      } catch {
        // use default error message
      }
    }

    throw new ApiError(errorMessage, response.status, errorDetails, errorCode, errorParams);
  }

  // Handle empty 204 No Content
  if (response.status === 204) {
    return {} as T;
  }

  const contentType = response.headers.get('content-type');
  if (contentType && contentType.includes('application/json')) {
    return response.json() as Promise<T>;
  }

  return response.text() as unknown as Promise<T>;
}

export const api = {
  get: <T>(path: string, options?: RequestOptions): Promise<T> => {
    return apiClient<T>(path, { ...options, method: 'GET' });
  },

  post: <T>(path: string, body?: unknown, options?: RequestOptions): Promise<T> => {
    return apiClient<T>(path, {
      ...options,
      method: 'POST',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  },

  put: <T>(path: string, body?: unknown, options?: RequestOptions): Promise<T> => {
    return apiClient<T>(path, {
      ...options,
      method: 'PUT',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  },

  patch: <T>(path: string, body?: unknown, options?: RequestOptions): Promise<T> => {
    return apiClient<T>(path, {
      ...options,
      method: 'PATCH',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  },

  delete: <T>(path: string, options?: RequestOptions): Promise<T> => {
    return apiClient<T>(path, { ...options, method: 'DELETE' });
  },
};

export default api;
