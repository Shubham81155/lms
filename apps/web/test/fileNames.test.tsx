// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { invalidateApiCache } from '@/hooks/useApiData';
import { FileLink } from '@/components/FileLink';
import { LessonFields, blankLesson } from '@/components/LessonFields';
import { LessonBody } from '@/components/course/lesson/LessonBody';
import type { Lesson } from '@/components/course/lesson/types';

const URL = '/api/v1/files/46a4de3e-99c1-4b79-a44b-d4f4eaa5bfaa';
let status = 200;
const calls: string[] = [];

beforeEach(() => {
  status = 200;
  calls.length = 0;
  invalidateApiCache();
  vi.stubGlobal('fetch', async (input: string) => {
    calls.push(String(input));
    return new Response(JSON.stringify(status === 200 ? { data: { filename: 'essay.pdf' } } : { error: 'File not found' }), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('links to handed-in files', () => {
  it('show the name of an uploaded file', async () => {
    render(<FileLink url={URL} />);
    expect((await screen.findByRole('link', { name: 'essay.pdf' })).getAttribute('href')).toBe(URL);
  });

  it('never show the raw address, even when the name cannot be read', async () => {
    status = 404;
    render(<FileLink url={URL} />);
    expect(await screen.findByRole('link', { name: 'Uploaded file' })).toBeTruthy();
  });

  it('show an outside address as it is, without asking for a name', () => {
    render(<FileLink url="https://example.com/work" />);
    expect(screen.getByRole('link', { name: 'https://example.com/work' })).toBeTruthy();
    expect(calls).toEqual([]);
  });
});

describe('a lesson with a file', () => {
  const fields = (url: string) =>
    render(
      <LessonFields
        lesson={blankLesson({ type: 'PDF_DOCUMENT', title: 'Notes', url })}
        label="lesson 1"
        courseId="c"
        onChange={() => {}}
        onDelete={() => {}}
      />
    );

  it('keeps the file name when the editor is opened again', async () => {
    fields(URL);
    expect(await screen.findByPlaceholderText('Uploaded file: essay.pdf')).toBeTruthy();
    expect(screen.queryByText(/Nothing attached yet/)).toBeNull();
  });

  it('warns the teacher while nothing is attached', () => {
    fields('');
    expect(screen.getByText(/Nothing attached yet/)).toBeTruthy();
  });

  it.each([
    ['PDF_DOCUMENT', true],
    ['VIDEO', true],
    ['RICHTEXT', false],
  ])('tells learners when the file is missing (%s: %s)', (contentType, told) => {
    const lesson = { id: 'l', title: 'Notes', contentType, bodyContent: 'Read this', mediaUrl: null, ltiToolLaunchUrl: null };
    render(<LessonBody lesson={lesson as unknown as Lesson} onScormCompleted={() => {}} />);
    expect(!!screen.queryByText(/has not been added yet/)).toBe(told);
  });
});
