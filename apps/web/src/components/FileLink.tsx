'use client';

import React from 'react';
import { useApiData } from '@/hooks/useApiData';
import { isUploadLink } from '@/lib/upload';
import { useT } from '@/lib/i18n';

/** The original name of a file uploaded here; null for an outside address, while loading, or when it cannot be read. */
export function useUploadedFileName(url: string | null | undefined): string | null {
  const link = url?.trim() ?? '';
  const { data } = useApiData<{ data: { filename: string } }>(isUploadLink(link) ? `${link}/info` : null);
  return data?.data.filename ?? null;
}

/** A link to handed-in work: an uploaded file shows its name, an outside address shows itself. */
export const FileLink: React.FC<{ url: string; className?: string }> = ({ url, className = '' }) => {
  const t = useT();
  const name = useUploadedFileName(url);
  return (
    <a className={`break-all text-brand-fg underline ${className}`} href={url} target="_blank" rel="noopener noreferrer">
      {isUploadLink(url) ? (name ?? t('builder.lesson.uploadedFile')) : url}
    </a>
  );
};
