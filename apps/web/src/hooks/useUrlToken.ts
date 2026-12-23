'use client';

import { useCallback, useEffect, useState } from 'react';

// Fallback for browsers that block session storage; also what a second effect run in development reads.
const memory = new Map<string, string>();

function recall(key: string): string {
  try {
    return sessionStorage.getItem(key) ?? memory.get(key) ?? '';
  } catch {
    return memory.get(key) ?? '';
  }
}

function remember(key: string, token: string): void {
  memory.set(key, token);
  try {
    sessionStorage.setItem(key, token);
  } catch {
    /* storage can be blocked: the token then lasts until the page is reloaded */
  }
}

/**
 * The one-time token of an e-mailed link (`?token=`), taken out of the address bar so it does not stay in the
 * history or get copied along. It is kept for this browser tab only, so a reload before the person has finished
 * still works; `forget` drops it once it has been used.
 *
 * `token` is null until the address has been read, and '' when there is none.
 */
export function useUrlToken(page: string): { token: string | null; forget: () => void } {
  const key = `lms_link_token:${page}`;
  const [token, setToken] = useState<string | null>(null);

  useEffect(() => {
    const url = new URL(window.location.href);
    const fromLink = url.searchParams.get('token');
    if (fromLink !== null) {
      if (fromLink) remember(key, fromLink);
      url.searchParams.delete('token');
      window.history.replaceState(null, '', url.pathname + url.search + url.hash);
    }
    setToken(fromLink || recall(key));
  }, [key]);

  const forget = useCallback(() => {
    memory.delete(key);
    try {
      sessionStorage.removeItem(key);
    } catch {
      /* nothing was stored */
    }
  }, [key]);

  return { token, forget };
}
