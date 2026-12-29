import assert from 'node:assert/strict';

import { render, screen } from '@testing-library/react';
import { test, vi } from 'vitest';

import TaskFiltersPanel from '@/modules/task-master/TaskFiltersPanel';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

/**
 * The status, priority and sort <select>s sat next to a <label> that was not tied to them, so
 * screen readers announced them as unnamed combo boxes and clicking the label did nothing.
 */
test('each filter select is named by its label', () => {
  render(
    <TaskFiltersPanel
      showFilters
      statusFilter="all"
      onStatusFilterChange={() => {}}
      priorityFilter="all"
      onPriorityFilterChange={() => {}}
      sortField="id"
      sortOrder="asc"
      onSortConfigChange={() => {}}
      statuses={['pending']}
      priorities={['high']}
      filteredTaskCount={1}
      totalTaskCount={1}
      onClearFilters={() => {}}
    />,
  );

  for (const name of ['filters.status', 'filters.priority', 'filters.sortBy']) {
    assert.equal(screen.getByRole('combobox', { name }).tagName, 'SELECT');
  }
});
