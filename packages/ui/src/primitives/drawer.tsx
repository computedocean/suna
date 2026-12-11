'use client';

import { Drawer as DrawerPrimitive } from '@base-ui/react/drawer';
import { CaretLeftIcon, CaretRightIcon, CheckIcon } from '@phosphor-icons/react';
import * as React from 'react';

import { MOBILE_BREAKPOINT } from '../hooks/use-mobile';
import { useMediaQuery } from '../hooks/use-media-query';
import {
  asChildRender,
  composeRefs,
  openState,
  Slot,
  stateRender,
  useNativeButton,
} from '../lib/base-ui-compat';
import { usePortalContainer } from '../lib/portal-container';
import { useUiStrings } from '../providers/ui-provider';
import {
  drawerRow,
  MENU_INDICATOR,
  MENU_INDICATOR_ICON,
  MENU_INSET,
  MENU_INSET_END,
  MENU_LABEL,
  MENU_SEPARATOR,
  type MenuRowSize,
} from './menu-recipe';
import {
  DialogDepthProvider,
  dialogContentZ,
  dialogOverlayZ,
  useDialogDepth,
  useDialogRootLayer,
} from '../lib/z-stack';
import { cn } from '../lib/utils';

type DrawerDirection = 'top' | 'bottom' | 'left' | 'right';

const SWIPE: Record<DrawerDirection, 'up' | 'down' | 'left' | 'right'> = {
  top: 'up',
  bottom: 'down',
  left: 'left',
  right: 'right',
};

const DrawerDirectionContext = React.createContext<DrawerDirection>('bottom');

/**
 * Closes the drawer a row sits in. A sub-drawer (`DrawerSub`) keeps its
 * parent's, so a pick in a sub-drawer closes the whole stack.
 */
const DrawerCloseContext = React.createContext<() => void>(() => {});

/**
 * True below the width where the sidebar becomes a sheet (768px). There a
 * dropdown menu opens as a drawer (`dropdown-menu.tsx`), and so does a command
 * picker (`command.tsx`).
 */
export function useDrawerViewport() {
  return useMediaQuery(`(max-width: ${MOBILE_BREAKPOINT - 1}px)`);
}

/** The dimmed page behind a drawer. */
const DRAWER_OVERLAY =
  'duration-moderate fixed inset-0 bg-black/50 transition-opacity ease-out data-ending-style:opacity-0 data-starting-style:opacity-0';

/** The grab bar at the top of a bottom drawer. */
const DRAWER_BAR = 'bg-muted mx-auto h-2 w-[100px] shrink-0 rounded-full';

export interface DrawerProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** The edge the drawer slides in from. Swiping back toward it dismisses the drawer. */
  direction?: DrawerDirection;
  modal?: boolean;
  children?: React.ReactNode;
}

function Drawer({
  open,
  defaultOpen,
  onOpenChange,
  direction = 'bottom',
  modal,
  children,
}: DrawerProps) {
  // On the dialogs' layer stack (`lib/z-stack`): a drawer opens above any open
  // dialog, sheet or drawer, and above the sidebar and its rail. A fixed z-50
  // put it under an open dialog and under the sidebar's edge strip (z-60).
  const layer = useDialogRootLayer({ open, defaultOpen, onOpenChange });
  const setOpen = layer.onOpenChange;
  const close = React.useCallback(() => setOpen(false), [setOpen]);
  return (
    <DialogDepthProvider depth={layer.depth}>
      <DrawerDirectionContext.Provider value={direction}>
        <DrawerCloseContext.Provider value={close}>
          <DrawerPrimitive.Root
            data-slot="drawer"
            open={layer.open}
            onOpenChange={(next) => setOpen(next)}
            swipeDirection={SWIPE[direction]}
            modal={modal}
          >
            {children}
          </DrawerPrimitive.Root>
        </DrawerCloseContext.Provider>
      </DrawerDirectionContext.Provider>
    </DialogDepthProvider>
  );
}

type ButtonLikeProps = React.ComponentProps<'button'> & { asChild?: boolean };

function DrawerTrigger({ asChild, children, ...props }: ButtonLikeProps) {
  const slot = asChildRender(asChild, children);
  const native = useNativeButton(asChild, children);
  return (
    <DrawerPrimitive.Trigger
      data-slot="drawer-trigger"
      {...props}
      ref={composeRefs((props as { ref?: React.Ref<HTMLButtonElement> }).ref, native.ref)}
      render={stateRender('button', openState, slot.render)}
      nativeButton={native.nativeButton}
    >
      {slot.children}
    </DrawerPrimitive.Trigger>
  );
}

function DrawerPortal({
  container,
  children,
}: {
  container?: HTMLElement | null;
  children?: React.ReactNode;
}) {
  const scoped = usePortalContainer();
  return (
    <DrawerPrimitive.Portal data-slot="drawer-portal" container={container ?? scoped}>
      {children}
    </DrawerPrimitive.Portal>
  );
}

function DrawerClose({ asChild, children, ...props }: ButtonLikeProps) {
  const slot = asChildRender(asChild, children);
  const native = useNativeButton(asChild, children);
  return (
    <DrawerPrimitive.Close
      data-slot="drawer-close"
      {...props}
      ref={composeRefs((props as { ref?: React.Ref<HTMLButtonElement> }).ref, native.ref)}
      render={slot.render}
      nativeButton={native.nativeButton}
    >
      {slot.children}
    </DrawerPrimitive.Close>
  );
}

function DrawerOverlay({ className, style, ...props }: React.ComponentProps<'div'>) {
  const depth = useDialogDepth();
  return (
    <DrawerPrimitive.Backdrop
      forceRender
      data-slot="drawer-overlay"
      className={cn(
        DRAWER_OVERLAY,
        'opacity-[calc(1-var(--drawer-swipe-progress,0))] data-swiping:duration-0',
        className,
      )}
      render={stateRender('div', openState)}
      style={{ zIndex: dialogOverlayZ(depth), ...style }}
      {...props}
    />
  );
}

/**
 * Slide-in per edge. The swipe offset Base UI writes while the drawer is
 * dragged moves the panel with the finger.
 */
const DRAWER_MOTION: Record<DrawerDirection, string> = {
  top: '[transform:translateY(var(--drawer-swipe-movement-y,0px))] data-starting-style:[transform:translateY(-100%)] data-ending-style:[transform:translateY(-100%)]',
  bottom:
    '[transform:translateY(var(--drawer-swipe-movement-y,0px))] data-starting-style:[transform:translateY(100%)] data-ending-style:[transform:translateY(100%)]',
  left: '[transform:translateX(var(--drawer-swipe-movement-x,0px))] data-starting-style:[transform:translateX(-100%)] data-ending-style:[transform:translateX(-100%)]',
  right:
    '[transform:translateX(var(--drawer-swipe-movement-x,0px))] data-starting-style:[transform:translateX(100%)] data-ending-style:[transform:translateX(100%)]',
};

function DrawerContent({
  className,
  children,
  bar = true,
  overlay = true,
  initialFocus,
  ...props
}: React.ComponentProps<'div'> & {
  bar?: boolean;
  /** False for a sub-drawer: its parent's overlay already dims the page. */
  overlay?: boolean;
  /** Where focus goes on open (Base UI `initialFocus`); default: the first tabbable element. */
  initialFocus?: React.ComponentProps<typeof DrawerPrimitive.Popup>['initialFocus'];
}) {
  const direction = React.useContext(DrawerDirectionContext);
  const depth = useDialogDepth();
  return (
    <DrawerPortal>
      {overlay ? <DrawerOverlay /> : null}
      {/* Base UI handles swipe-to-dismiss and touch scroll locking in the viewport. */}
      <DrawerPrimitive.Viewport className="fixed inset-0" style={{ zIndex: dialogContentZ(depth) }}>
        <DrawerPrimitive.Popup
          data-slot="drawer-content"
          // The vaul attribute, kept: callers and the classes below style by it.
          data-vaul-drawer-direction={direction}
          className={cn(
            'group/drawer-content bg-background duration-moderate fixed flex h-auto flex-col transition-transform ease-out outline-none data-swiping:duration-0 data-swiping:select-none',
            DRAWER_MOTION[direction],
            'data-[vaul-drawer-direction=top]:inset-x-0 data-[vaul-drawer-direction=top]:top-0 data-[vaul-drawer-direction=top]:mb-24 data-[vaul-drawer-direction=top]:max-h-[80vh] data-[vaul-drawer-direction=top]:rounded-b-xl data-[vaul-drawer-direction=top]:border-b',
            'data-[vaul-drawer-direction=bottom]:inset-x-0 data-[vaul-drawer-direction=bottom]:bottom-0 data-[vaul-drawer-direction=bottom]:mt-24 data-[vaul-drawer-direction=bottom]:max-h-[80vh] data-[vaul-drawer-direction=bottom]:rounded-t-xl data-[vaul-drawer-direction=bottom]:border-t',
            'data-[vaul-drawer-direction=right]:inset-y-0 data-[vaul-drawer-direction=right]:right-0 data-[vaul-drawer-direction=right]:w-3/4 data-[vaul-drawer-direction=right]:border-l data-[vaul-drawer-direction=right]:sm:max-w-sm',
            'data-[vaul-drawer-direction=left]:inset-y-0 data-[vaul-drawer-direction=left]:left-0 data-[vaul-drawer-direction=left]:w-3/4 data-[vaul-drawer-direction=left]:border-r data-[vaul-drawer-direction=left]:sm:max-w-sm',
            className,
          )}
          render={stateRender('div', openState)}
          initialFocus={initialFocus}
          {...props}
        >
          {bar && (
            <div className={cn(DRAWER_BAR, 'mt-4 hidden group-data-[vaul-drawer-direction=bottom]/drawer-content:block')} />
          )}
          {children}
        </DrawerPrimitive.Popup>
      </DrawerPrimitive.Viewport>
    </DrawerPortal>
  );
}

function DrawerHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="drawer-header"
      className={cn('flex flex-col gap-1.5 p-4', className)}
      {...props}
    />
  );
}

function DrawerFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="drawer-footer"
      className={cn('mt-auto flex flex-col gap-2 p-4', className)}
      {...props}
    />
  );
}

function DrawerTitle({
  className,
  asChild,
  children,
  ...props
}: React.ComponentProps<'h2'> & { asChild?: boolean }) {
  return (
    <DrawerPrimitive.Title
      data-slot="drawer-title"
      className={cn('text-foreground font-semibold', className)}
      {...props}
      {...asChildRender(asChild, children)}
    />
  );
}

function DrawerDescription({
  className,
  asChild,
  children,
  ...props
}: React.ComponentProps<'p'> & { asChild?: boolean }) {
  return (
    <DrawerPrimitive.Description
      data-slot="drawer-description"
      className={cn('text-muted-foreground text-sm', className)}
      {...props}
      {...asChildRender(asChild, children)}
    />
  );
}

/* ---------- menu parts: a drawer that holds a list of actions ---------- */

/**
 * A menu drawer is one surface: the floating panel's colour, the handle, then
 * the rows. No box sits inside it. While a sub-drawer is open, this drawer
 * steps out, so only one drawer shows at a time.
 */
const DRAWER_MENU_PANEL =
  'bg-popover text-popover-foreground w-full min-w-0 max-w-none overflow-hidden rounded-b-none p-0 shadow-none transition-[transform,opacity] data-nested-drawer-open:pointer-events-none data-nested-drawer-open:opacity-0';

/** The rows: the menu panel's `p-1`, scrolling inside, clear of the home indicator. */
const DRAWER_MENU_BODY =
  'min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain p-1 pb-[max(0.25rem,env(safe-area-inset-bottom))]';

/** The handle of a menu drawer: the drawer's bar with less room above it. */
const DRAWER_MENU_HANDLE = cn(DRAWER_BAR, 'mt-2 mb-1');

/**
 * The panel of a menu drawer. The caller's classes go first, so the drawer's
 * width, corners and padding win over a `w-56` or `p-0` written for a dropdown.
 */
function DrawerMenuContent({
  className,
  children,
  bare,
  ...props
}: Omit<React.ComponentProps<typeof DrawerContent>, 'bar' | 'overlay'> & {
  /** Content that brings its own padding and scroll, such as a command list. */
  bare?: boolean;
}) {
  return (
    <DrawerContent bar={false} className={cn(className, DRAWER_MENU_PANEL)} {...props}>
      <div aria-hidden className={DRAWER_MENU_HANDLE} />
      {bare ? children : <div className={DRAWER_MENU_BODY}>{children}</div>}
    </DrawerContent>
  );
}

type DrawerRowProps = Omit<React.ComponentPropsWithoutRef<'button'>, 'onSelect'> & {
  /** Renders the child (a link) as the row. */
  asChild?: boolean;
  size?: MenuRowSize;
  /** Accepted for menu parity: a drawer has no typeahead. */
  textValue?: string;
  /** Runs on a pick. `event.preventDefault()` keeps the drawer open. */
  onSelect?: (event: Event) => void;
};

/** A pick: the row's own click, then `onSelect`, then the drawer closes unless `onSelect` kept it open. */
function useRowPick(
  onSelect: ((event: Event) => void) | undefined,
  onClick: React.MouseEventHandler<HTMLButtonElement> | undefined,
  disabled: boolean | undefined,
) {
  const close = React.useContext(DrawerCloseContext);
  return (event: React.MouseEvent<HTMLButtonElement>) => {
    onClick?.(event);
    if (disabled) return;
    if (onSelect) {
      const select = new CustomEvent('menu.itemSelect', {
        bubbles: true,
        cancelable: true,
        detail: { originalEvent: event.nativeEvent },
      });
      const target = event.currentTarget;
      target.addEventListener('menu.itemSelect', onSelect as EventListener, { once: true });
      target.dispatchEvent(select);
      if (select.defaultPrevented) return;
    }
    close();
  };
}

export type DrawerItemProps = DrawerRowProps & {
  inset?: boolean;
  variant?: 'default' | 'destructive';
};

/** An action row: a button, or the link passed with `asChild`. A pick closes the drawer. */
const DrawerItem = React.forwardRef<HTMLButtonElement, DrawerItemProps>(
  (
    {
      className,
      asChild,
      inset,
      variant = 'default',
      size = 'sm',
      textValue: _textValue,
      onSelect,
      onClick,
      disabled,
      children,
      ...props
    },
    ref,
  ) => {
    const pick = useRowPick(onSelect, onClick, disabled);
    const classes = drawerRow(size, variant, cn(inset && MENU_INSET, className));
    if (asChild) {
      return (
        <Slot
          ref={ref as React.Ref<HTMLElement>}
          data-slot="drawer-item"
          className={classes}
          aria-disabled={disabled || undefined}
          {...props}
          onClick={pick}
        >
          {children}
        </Slot>
      );
    }
    return (
      <button
        ref={ref}
        type="button"
        data-slot="drawer-item"
        className={classes}
        disabled={disabled}
        {...props}
        onClick={pick}
      >
        {children}
      </button>
    );
  },
);
DrawerItem.displayName = 'DrawerItem';

/** The checkbox control, drawn: the row is the control (role, keyboard, click). */
function DrawnCheckbox({ checked }: { checked: boolean }) {
  return (
    <span
      className={cn(
        'border-muted-foreground/60 text-background flex size-4 items-center justify-center rounded-sm border',
        checked && 'border-kortix-blue bg-kortix-blue',
      )}
    >
      {checked ? <CheckIcon weight="bold" className="size-3" /> : null}
    </span>
  );
}

export type DrawerCheckboxItemProps = Omit<DrawerRowProps, 'onChange' | 'asChild'> & {
  asChild?: boolean;
  checked?: boolean | 'indeterminate';
  defaultChecked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  /** The check on the trailing edge. */
  reverse?: boolean;
  /** `check`: a check on picked rows only. `checkbox`: a box on every row. */
  indicator?: 'check' | 'checkbox';
};

const DrawerCheckboxItem = React.forwardRef<HTMLButtonElement, DrawerCheckboxItemProps>(
  (
    {
      className,
      checked,
      defaultChecked,
      onCheckedChange,
      reverse,
      indicator = 'check',
      size = 'sm',
      asChild: _asChild,
      textValue: _textValue,
      onSelect,
      onClick,
      disabled,
      children,
      ...props
    },
    ref,
  ) => {
    const [inner, setInner] = React.useState(defaultChecked ?? false);
    const on = checked === undefined ? inner : checked === true;
    const pick = useRowPick(
      onSelect,
      (event) => {
        onClick?.(event);
        if (disabled) return;
        setInner(!on);
        onCheckedChange?.(!on);
      },
      disabled,
    );
    const state = checked === 'indeterminate' ? 'indeterminate' : on ? 'checked' : 'unchecked';
    return (
      <button
        ref={ref}
        type="button"
        role="checkbox"
        aria-checked={checked === 'indeterminate' ? 'mixed' : on}
        data-state={state}
        data-slot="drawer-checkbox-item"
        className={drawerRow(size, 'default', cn(reverse ? MENU_INSET_END : MENU_INSET, className))}
        disabled={disabled}
        {...props}
        onClick={pick}
      >
        <span className={cn(MENU_INDICATOR, 'absolute', reverse ? 'right-2' : 'left-2')}>
          {indicator === 'checkbox' ? (
            <DrawnCheckbox checked={on} />
          ) : on ? (
            <CheckIcon className={MENU_INDICATOR_ICON} />
          ) : null}
        </span>
        {children}
      </button>
    );
  },
);
DrawerCheckboxItem.displayName = 'DrawerCheckboxItem';

const DrawerRadioContext = React.createContext<{
  value: string | undefined;
  pick: (value: string) => void;
} | null>(null);

export interface DrawerRadioGroupProps
  extends Omit<React.ComponentPropsWithoutRef<'div'>, 'defaultValue'> {
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
}

const DrawerRadioGroup = React.forwardRef<HTMLDivElement, DrawerRadioGroupProps>(
  ({ value, defaultValue, onValueChange, ...props }, ref) => {
    const [inner, setInner] = React.useState(defaultValue);
    const current = value ?? inner;
    const context = React.useMemo(
      () => ({
        value: current,
        pick: (next: string) => {
          setInner(next);
          onValueChange?.(next);
        },
      }),
      [current, onValueChange],
    );
    return (
      <DrawerRadioContext.Provider value={context}>
        <div ref={ref} role="radiogroup" data-slot="drawer-radio-group" {...props} />
      </DrawerRadioContext.Provider>
    );
  },
);
DrawerRadioGroup.displayName = 'DrawerRadioGroup';

export type DrawerRadioItemProps = Omit<DrawerRowProps, 'value'> & {
  value: string;
  side?: 'left' | 'right';
};

const DrawerRadioItem = React.forwardRef<HTMLButtonElement, DrawerRadioItemProps>(
  (
    {
      className,
      value,
      side = 'right',
      size = 'sm',
      asChild: _asChild,
      textValue: _textValue,
      onSelect,
      onClick,
      disabled,
      children,
      ...props
    },
    ref,
  ) => {
    const group = React.useContext(DrawerRadioContext);
    const checked = group?.value === value;
    const pick = useRowPick(
      onSelect,
      (event) => {
        onClick?.(event);
        if (!disabled) group?.pick(value);
      },
      disabled,
    );
    const indicator = (
      <span className={MENU_INDICATOR}>
        {checked ? <CheckIcon className={MENU_INDICATOR_ICON} /> : null}
      </span>
    );
    const label = <span className="flex min-w-0 flex-1 items-center gap-2">{children}</span>;
    return (
      <button
        ref={ref}
        type="button"
        role="radio"
        aria-checked={checked}
        data-state={checked ? 'checked' : 'unchecked'}
        data-slot="drawer-radio-item"
        className={drawerRow(size, 'default', className)}
        disabled={disabled}
        {...props}
        onClick={pick}
      >
        {side === 'left' ? indicator : null}
        {label}
        {side === 'right' ? indicator : null}
      </button>
    );
  },
);
DrawerRadioItem.displayName = 'DrawerRadioItem';

const DrawerGroup = React.forwardRef<HTMLDivElement, React.ComponentPropsWithoutRef<'div'>>(
  (props, ref) => <div ref={ref} role="group" data-slot="drawer-group" {...props} />,
);
DrawerGroup.displayName = 'DrawerGroup';

const DrawerLabel = React.forwardRef<
  HTMLDivElement,
  React.ComponentPropsWithoutRef<'div'> & { inset?: boolean }
>(({ className, inset, ...props }, ref) => (
  <div
    ref={ref}
    data-slot="drawer-label"
    className={cn(MENU_LABEL, inset && MENU_INSET, className)}
    {...props}
  />
));
DrawerLabel.displayName = 'DrawerLabel';

const DrawerSeparator = React.forwardRef<HTMLDivElement, React.ComponentPropsWithoutRef<'div'>>(
  ({ className, ...props }, ref) => (
    <div
      ref={ref}
      role="separator"
      data-slot="drawer-separator"
      className={cn(MENU_SEPARATOR, className)}
      {...props}
    />
  ),
);
DrawerSeparator.displayName = 'DrawerSeparator';

export interface DrawerSubProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  children?: React.ReactNode;
}

/**
 * A drawer opened from a row of another drawer. It takes the parent's place
 * (the parent steps out, `DRAWER_MENU_PANEL`), and its Back row brings the
 * parent back. A tap on the dimmed page or a swipe down closes both.
 */
function DrawerSub({ open, defaultOpen, onOpenChange, children }: DrawerSubProps) {
  const closeAll = React.useContext(DrawerCloseContext);
  const layer = useDialogRootLayer({ open, defaultOpen, onOpenChange });
  const setOpen = layer.onOpenChange;
  return (
    <DialogDepthProvider depth={layer.depth}>
      <DrawerDirectionContext.Provider value="bottom">
        <DrawerPrimitive.Root
          data-slot="drawer-sub"
          open={layer.open}
          swipeDirection="down"
          onOpenChange={(next, details) => {
            setOpen(next);
            // Back and Escape step back to the parent drawer.
            if (!next && (details.reason === 'outside-press' || details.reason === 'swipe')) {
              closeAll();
            }
          }}
        >
          {children}
        </DrawerPrimitive.Root>
      </DrawerDirectionContext.Provider>
    </DialogDepthProvider>
  );
}

export type DrawerSubTriggerProps = Omit<React.ComponentPropsWithoutRef<'button'>, 'onSelect'> & {
  inset?: boolean;
  size?: MenuRowSize;
  textValue?: string;
};

/** The row that opens a `DrawerSub`: a row with a trailing caret. */
const DrawerSubTrigger = React.forwardRef<HTMLButtonElement, DrawerSubTriggerProps>(
  ({ className, inset, size = 'sm', textValue: _textValue, children, ...props }, ref) => (
    <DrawerPrimitive.Trigger
      ref={ref}
      data-slot="drawer-sub-trigger"
      className={drawerRow(size, 'default', cn('group', inset && MENU_INSET, className))}
      {...props}
      render={stateRender('button', openState)}
    >
      {children}
      <CaretRightIcon className="text-muted-foreground ml-auto size-3.5" />
    </DrawerPrimitive.Trigger>
  ),
);
DrawerSubTrigger.displayName = 'DrawerSubTrigger';

/** The panel of a `DrawerSub`: Back, a separator, then the rows. */
function DrawerSubContent({ className, children, ...props }: React.ComponentProps<'div'>) {
  const back = useUiStrings().back;
  return (
    <DrawerContent
      bar={false}
      overlay={false}
      className={cn(className, DRAWER_MENU_PANEL)}
      {...props}
    >
      <div aria-hidden className={DRAWER_MENU_HANDLE} />
      <div className={DRAWER_MENU_BODY}>
        <DrawerPrimitive.Close
          data-slot="drawer-sub-back"
          className={drawerRow('sm', 'default', 'text-muted-foreground')}
        >
          <CaretLeftIcon />
          {back}
        </DrawerPrimitive.Close>
        <div role="separator" className={MENU_SEPARATOR} />
        {children}
      </div>
    </DrawerContent>
  );
}

export {
  Drawer,
  DrawerCheckboxItem,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerGroup,
  DrawerHeader,
  DrawerItem,
  DrawerLabel,
  DrawerMenuContent,
  DrawerOverlay,
  DrawerPortal,
  DrawerRadioGroup,
  DrawerRadioItem,
  DrawerSeparator,
  DrawerSub,
  DrawerSubContent,
  DrawerSubTrigger,
  DrawerTitle,
  DrawerTrigger,
};
