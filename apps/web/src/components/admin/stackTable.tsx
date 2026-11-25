import React from 'react';

/**
 * Class names for a data table that becomes a list of cards below the md breakpoint: the header row is hidden,
 * each row is a block and each cell shows its column name (CellLabel) beside its value. From md up it is an
 * ordinary table again, so wide screens keep columns and phones never scroll sideways to reach the actions.
 */
export const stackTable = {
  table: 'w-full text-left text-xs',
  thead: 'hidden md:table-header-group',
  tbody: 'block md:table-row-group divide-y divide-line',
  tr: 'block py-2 md:table-row md:py-0',
  // Cells set their own padding (e.g. 'px-4 py-1 md:py-3').
  /** A cell with a label on phones: label left, value right. */
  cell: 'flex items-start justify-between gap-3 md:table-cell',
  /** A cell that takes the full width on phones (title, actions, expanded panels). */
  block: 'block md:table-cell',
};

/** The column name, shown only while the table is stacked (phones). */
export const CellLabel: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <span className="shrink-0 font-sans text-[11px] font-semibold uppercase tracking-wider text-ink-subtle md:hidden">{children}</span>
);
