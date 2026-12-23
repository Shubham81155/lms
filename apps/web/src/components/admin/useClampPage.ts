import { useEffect } from 'react';

/** The page to show once a list has shrunk to `totalPages` (undefined while it loads): the last one that still exists. */
export const clampPage = (page: number, totalPages: number | undefined) =>
  totalPages === undefined ? page : Math.min(page, Math.max(1, totalPages));

/** Steps back to the last page when the current one is gone, for example after acting on its only row. */
export function useClampPage(page: number, totalPages: number | undefined, setPage: (page: number) => void) {
  useEffect(() => {
    const next = clampPage(page, totalPages);
    if (next !== page) setPage(next);
  }, [page, totalPages, setPage]);
}
