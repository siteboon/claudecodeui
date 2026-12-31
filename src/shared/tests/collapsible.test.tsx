import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/shared/ui';

it('mounts a closed body on first open and keeps it mounted afterwards', () => {
  render(
    <Collapsible>
      <CollapsibleTrigger>toggle</CollapsibleTrigger>
      <CollapsibleContent>body</CollapsibleContent>
    </Collapsible>,
  );

  expect(screen.queryByText('body')).toBeNull();
  fireEvent.click(screen.getByText('toggle'));
  expect(screen.queryByText('body')).not.toBeNull();
  fireEvent.click(screen.getByText('toggle'));
  expect(screen.queryByText('body')).not.toBeNull();
});

it('mounts a body that starts open', () => {
  render(<Collapsible defaultOpen><CollapsibleContent>body</CollapsibleContent></Collapsible>);
  expect(screen.queryByText('body')).not.toBeNull();
});
