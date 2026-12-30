import * as React from 'react';
import { type VariantProps } from 'class-variance-authority';

import { cn } from '@/shared/utils';
import { badgeVariants } from '@/shared/ui/BadgeBindings';

type BadgeProps = React.HTMLAttributes<HTMLDivElement> & VariantProps<typeof badgeVariants>;

/** Used by the browser-use, chat, mcp, settings, sidebar and skills modules for short status labels. */
export function Badge({ className, variant, ...props }: BadgeProps) {
  return <div className={cn(badgeVariants({ variant }), className)} {...props} />;
}
