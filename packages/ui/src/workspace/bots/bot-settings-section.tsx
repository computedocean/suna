'use client';

import type { ReactNode } from 'react';

import { cn } from '../../lib/utils';
import { SETTINGS_ROW_GROUP_CLASS } from '../../primitives/settings-row';

/**
 * The Bot settings card: the settings row group (`SETTINGS_ROW_GROUP_CLASS`)
 * without its gutter hang. The pane's other blocks (the General hero, the
 * Instructions field, the Apps search) fill the pane's column edge to edge,
 * so the card does too: every box in a pane shares one left and right edge.
 */
export const BOT_SETTINGS_CARD = cn(SETTINGS_ROW_GROUP_CLASS, 'sm:mx-0');

/** One card row: the inset every row of every pane shares, so text starts on one x. */
export const BOT_SETTINGS_ROW = 'flex min-h-14 items-center gap-4 px-4 py-3';

/**
 * One setting in a card: its name and, when it states a fact, one muted line
 * under it at the left; the control at the right edge.
 */
export function BotSettingsRow({
  label,
  description,
  htmlFor,
  labelId,
  descriptionId,
  children,
  className,
}: {
  label: ReactNode;
  description?: ReactNode;
  /** The control's id: the label then names and toggles it. */
  htmlFor?: string;
  labelId?: string;
  descriptionId?: string;
  children?: ReactNode;
  className?: string;
}) {
  const Label = htmlFor ? 'label' : 'span';
  return (
    <div className={cn(BOT_SETTINGS_ROW, className)}>
      <div className="min-w-0 flex-1">
        <Label id={labelId} htmlFor={htmlFor} className="text-foreground block truncate text-sm leading-tight">
          {label}
        </Label>
        {description ? (
          <p id={descriptionId} className="text-muted-foreground mt-1 text-xs leading-tight text-pretty">
            {description}
          </p>
        ) : null}
      </div>
      {children ? <div className="flex shrink-0 items-center">{children}</div> : null}
    </div>
  );
}

/**
 * A titled block of a settings pane: its name (and an optional action on the
 * same line) above its content. Blocks are set apart by space, not rules.
 */
export function BotSettingsSection({
  title,
  action,
  children,
  labelId,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
  /** The heading's id, for a control that names itself by it. */
  labelId?: string;
}) {
  return (
    <section className="space-y-2" aria-labelledby={labelId}>
      <div className="flex min-h-8 items-center justify-between gap-2">
        <h3 id={labelId} className="text-foreground text-sm font-medium">
          {title}
        </h3>
        {action}
      </div>
      {children}
    </section>
  );
}
