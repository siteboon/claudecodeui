import { useRef } from 'react';
import type { ReactNode } from 'react';

import { PaletteOpsContext } from '@/modules/command-palette/context/PaletteOpsContextBindings';
import type { PaletteOps } from '@/modules/command-palette/context/PaletteOpsContextBindings';

/** Mounted by the project-workspace module so CommandPalette and the chat, code-editor and sidebar modules share one set of palette operations. */
export function PaletteOpsProvider({ children }: { children: ReactNode }) {
  const ref = useRef<Partial<PaletteOps>>({});
  return <PaletteOpsContext.Provider value={ref}>{children}</PaletteOpsContext.Provider>;
}
