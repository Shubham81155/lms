// @vitest-environment jsdom
import React, { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { en } from '@/locales/en';
import { api } from '@/lib/api';
import { invalidateApiCache } from '@/hooks/useApiData';
import { clampPage, useClampPage } from '@/components/admin/useClampPage';
import { settableStatuses } from '@/components/admin/users/shared';
import { MinorControls } from '@/components/admin/users/MinorControls';
import { changedFields } from '@/components/admin/org/BrandingPanel';
import { CampusPanel } from '@/components/admin/org/CampusPanel';
import { GrievanceOfficerPanel } from '@/components/admin/GrievanceOfficerPanel';
import { RetentionPanel } from '@/components/admin/RetentionPanel';
import { BreachRegisterPanel } from '@/components/admin/BreachRegisterPanel';
import { BulkImport } from '@/components/admin/BulkImport';

const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;

beforeEach(() => invalidateApiCache());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('helpers', () => {
  it('steps back to the last page that exists, and waits while the list loads', () => {
    expect(clampPage(3, 2)).toBe(2);
    expect(clampPage(2, 0)).toBe(1);
    expect(clampPage(2, 5)).toBe(2);
    expect(clampPage(4, undefined)).toBe(4);
    const List = () => {
      const [page, setPage] = useState(3);
      useClampPage(page, 2, setPage);
      return <p>page {page}</p>;
    };
    render(<List />);
    expect(screen.getByText('page 2')).toBeTruthy();
  });

  it('offers "invited" only for someone who still is', () => {
    expect(settableStatuses('ACTIVE')).not.toContain('INVITED');
    expect(settableStatuses('INVITED')).toContain('INVITED');
  });

  it('sends only the branding fields that changed', () => {
    const saved = { name: 'Uni', primaryColor: '#111111', logoUrl: null };
    expect(changedFields({ name: 'Uni', primaryColor: '#222222', logoUrl: '' }, saved)).toEqual({ primaryColor: '#222222' });
  });
});

describe('grievance officer', () => {
  it('cannot be saved when the current details did not load', async () => {
    vi.spyOn(api, 'get').mockRejectedValue(new Error('Too many requests'));
    render(<GrievanceOfficerPanel />);
    await screen.findByText('Too many requests');
    expect(button('Save').disabled).toBe(true);
  });
});

describe('campus form', () => {
  it('keeps what was typed when the save fails', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({ data: [] });
    vi.spyOn(api, 'post').mockRejectedValue(new Error('That code is taken'));
    const { container } = render(<CampusPanel />);
    const [name, code] = [...container.querySelectorAll('input')];
    fireEvent.change(name, { target: { value: 'North' } });
    fireEvent.change(code, { target: { value: 'NORTH' } });
    fireEvent.submit(container.querySelector('form')!);
    await screen.findByText('That code is taken');
    expect(name.value).toBe('North');
    expect(code.value).toBe('NORTH');
  });
});

describe('under-18 mark', () => {
  const person = { id: 'u1', firstName: 'Ada', lastName: 'L' } as never;

  it('is cleared only after a confirmation', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({
      data: { isMinor: true, guardianEmail: 'g@x.org', guardianConsentAt: null, pendingRequestExpiresAt: null },
    });
    const put = vi.spyOn(api, 'put').mockResolvedValue({
      data: { isMinor: false, guardianEmail: null, guardianConsentAt: null, pendingRequestExpiresAt: null },
    });
    render(<MinorControls person={person} onNotice={() => {}} />);
    await waitFor(() => expect(button('Clear under-18 mark').disabled).toBe(false));
    fireEvent.click(button('Clear under-18 mark'));
    expect(put).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear under-18 mark' })[1]);
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
  });

  it('cannot be changed when its state did not load', async () => {
    vi.spyOn(api, 'get').mockRejectedValue(new Error('No connection'));
    render(<MinorControls person={person} onNotice={() => {}} />);
    await screen.findByText('No connection');
    expect(button('Mark as under 18').disabled).toBe(true);
    expect(button('Clear under-18 mark').disabled).toBe(true);
  });
});

describe('retention', () => {
  it('withdraws "Remove it now" when the policy on screen is edited', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({
      data: {
        enabled: true,
        dryRun: false,
        notificationsDays: 365,
        rowCap: 1000,
        lastRun: null,
        classes: [{ key: 'notifications', field: 'notificationsDays', label: 'Notifications', what: '', min: 30 }],
      },
    });
    const { container } = render(<RetentionPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Run now…' }));
    expect(button('Remove it now')).toBeTruthy();
    fireEvent.change(container.querySelector('input[inputmode="numeric"]')!, { target: { value: '3650' } });
    expect(screen.queryByRole('button', { name: 'Remove it now' })).toBeNull();
    fireEvent.change(container.querySelector('input[inputmode="numeric"]')!, { target: { value: '365' } });
    expect(screen.queryByRole('button', { name: 'Remove it now' })).toBeNull();
  });
});

describe('breach notice', () => {
  it('keeps showing how many addresses failed after the register reloads', async () => {
    const breach = {
      id: 'b1',
      title: 'Lost laptop',
      description: 'A laptop was lost',
      status: 'CONTAINED',
      severity: 'HIGH',
      detectedAt: '2026-12-01T10:00:00Z',
      occurredAt: null,
      containment: 'Wiped',
      boardNotifiedAt: null,
      peopleNotifiedAt: null as string | null,
      noNotificationReason: null,
      categories: [],
      affectedEstimate: 5,
      closedAt: null,
      hoursLeft: 10,
      overdue: false,
      dueAt: '2026-12-04T10:00:00Z',
    };
    let current = breach;
    vi.spyOn(api, 'get').mockImplementation(async () => ({ data: [current], summary: { open: 1, overdue: 0 } }) as never);
    vi.spyOn(api, 'post').mockImplementation(async (_p, body) => {
      if ((body as { dryRun?: boolean }).dryRun) return { data: { recipients: 5 } } as never;
      current = { ...breach, peopleNotifiedAt: '2026-12-02T10:00:00Z' };
      return { data: { sent: 3, failed: 2 } } as never;
    });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const consequencesLabel = en['ident.breach.consequences'];
    const adviceLabel = en['ident.breach.advice'];
    const contactLabel = en['ident.breach.contact'];
    render(<BreachRegisterPanel />);
    await screen.findByText(/Lost laptop/);
    fireEvent.click(button(en['ident.breach.update']));
    fireEvent.click(button('E-mail the breach notice to everyone'));
    const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
    type(consequencesLabel, 'Names may be seen');
    type(adviceLabel, 'Change your password');
    type(contactLabel, 'dpo@uni.edu');
    fireEvent.click(button(en['ident.breach.reviewSend']));
    await screen.findByText(/2 could not be sent/);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText(/2 could not be sent/)).toBeTruthy();
  });
});

describe('CSV import', () => {
  const file = (name: string, size = 10) => {
    const f = new File(['email\na@b.co'], name, { type: 'text/csv' });
    Object.defineProperty(f, 'size', { value: size });
    Object.defineProperty(f, 'text', { value: async () => 'email\na@b.co' });
    return f;
  };

  it('drops the earlier file when a new one is refused', async () => {
    vi.spyOn(api, 'post').mockResolvedValue({
      data: { dryRun: true, summary: { rows: 1, toCreate: 1, created: 0, existing: 0, enrolled: 0, errors: 0 }, rows: [] },
    });
    const { container } = render(<BulkImport onDone={() => {}} onCancel={() => {}} />);
    const input = container.querySelector('input[type="file"]')!;
    fireEvent.change(input, { target: { files: [file('people.csv')] } });
    await screen.findByRole('button', { name: 'Import 1 person' });
    fireEvent.change(input, { target: { files: [file('big.csv', 3_000_000)] } });
    await screen.findByText(/larger than 2 MB/);
    expect(button('Import').disabled).toBe(true);
    expect(screen.queryByText('people.csv')).toBeNull();
  });
});
