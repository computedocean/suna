'use client';

import * as React from 'react';
import {
  asChildRender,
  composeRefs,
  openState,
  splitPosition,
  stateRender,
  useNativeButton,
} from '../lib/base-ui-compat';
import { cn } from '../lib/utils';
import {
  makeMenuCheckboxItem,
  makeMenuItem,
  makeMenuLabel,
  makeMenuRadioItem,
  makeMenuSeparator,
  makeMenuSubTrigger,
  MenuContentImpl,
  MenuGroup,
  MenuPortalPassthrough,
  MenuPrimitive,
  MenuRadioGroup,
  MenuSub,
  useMenuRoot,
  type MenuContentProps,
  type MenuRootProps,
} from './menu-base';
import {
  Drawer,
  DrawerCheckboxItem,
  DrawerGroup,
  DrawerItem,
  DrawerLabel,
  DrawerMenuContent,
  DrawerRadioGroup,
  DrawerRadioItem,
  DrawerSeparator,
  DrawerSub,
  DrawerSubContent,
  DrawerSubTrigger,
  DrawerTrigger,
  useDrawerViewport,
} from './drawer';
import { MENU_PANEL_STATIC, MENU_SHORTCUT } from './menu-recipe';
import { triggerVariants, type TriggerVariantProps } from './trigger-variants';

/**
 * The row recipe, the panel and the label/separator/shortcut classes live in
 * `./menu-recipe`, shared with `context-menu.tsx` — see that file for why the
 * four row components here (Item, SubTrigger, CheckboxItem, RadioItem) are no
 * longer allowed to style themselves.
 *
 * A dropdown is anchored to a trigger, so its panel is at least as wide as a
 * typical trigger. A right-click menu has no trigger width to match and floors
 * itself lower.
 *
 * No enter/exit animation on the root panel or the submenu. The root panel
 * used to `animate-in` (fade + `zoom-in-95` + a 2-unit slide, ~150ms). The
 * library kept the node mounted until `animate-out` fired `animationend`, so
 * every open AND every close waited on the animation. People
 * open these menus tens of times a day; the project sidebar's workspace
 * switcher is the worst case. The motion read as the menu lagging behind the
 * click, and it dropped frames under load. The panel now paints on the frame it
 * mounts and unmounts on the frame it closes.
 *
 * The submenu lost its animation earlier for a second reason: it opens INTO the
 * pointer's path, so the slide moved its rows away from the cursor.
 */
const DROPDOWN_PANEL = cn(MENU_PANEL_STATIC, 'min-w-[14rem] overflow-hidden');

/**
 * Below 768px (`useDrawerViewport`) every part renders its `Drawer` twin
 * (`drawer.tsx`): the menu opens as a bottom drawer of rows, a submenu as a
 * drawer that takes its parent's place, with a Back row. Call sites do not
 * change. The root decides, because it mounts with its trigger, long before
 * the menu opens, so the query has settled by the first open.
 */
const DrawerModeContext = React.createContext(false);

/** One part, two renderings: the menu's, or its drawer twin below 768px. */
function viewportPart<P extends object, R>(
  MenuPart: React.ComponentType<P>,
  DrawerPart: React.ComponentType<never>,
  name: string,
) {
  const Part = React.forwardRef<R, P>((props, ref) => {
    const drawer = React.useContext(DrawerModeContext);
    const Rendered = (drawer ? DrawerPart : MenuPart) as React.ComponentType<
      Record<string, unknown>
    >;
    return <Rendered {...(props as Record<string, unknown>)} ref={ref} />;
  });
  Part.displayName = name;
  return Part;
}

function DropdownMenu({ onOpenChange, dir: _dir, children, ...props }: MenuRootProps) {
  const root = useMenuRoot(onOpenChange);
  const drawer = useDrawerViewport();
  if (drawer) {
    return (
      <DrawerModeContext.Provider value={true}>
        <Drawer open={props.open} defaultOpen={props.defaultOpen} onOpenChange={onOpenChange}>
          {children}
        </Drawer>
      </DrawerModeContext.Provider>
    );
  }
  return root.wrap(
    <MenuPrimitive.Root {...props} onOpenChange={root.onOpenChange}>
      {children}
    </MenuPrimitive.Root>,
  );
}

const DropdownMenuTrigger = React.forwardRef<
  HTMLButtonElement,
  Omit<React.ComponentPropsWithoutRef<'button'>, 'size'> &
    TriggerVariantProps & { asChild?: boolean }
>(({ className, variant, size, asChild, children, ...props }, ref) => {
  const drawer = React.useContext(DrawerModeContext);
  const slot = asChildRender(asChild, children);
  const native = useNativeButton(asChild, children);
  if (drawer) {
    return (
      <DrawerTrigger
        ref={ref}
        asChild={asChild}
        {...props}
        className={asChild ? className : cn(triggerVariants({ variant, size }), className)}
      >
        {children}
      </DrawerTrigger>
    );
  }
  return (
    <MenuPrimitive.Trigger
      ref={composeRefs(ref, native.ref)}
      {...props}
      // With `asChild` the child owns its styling — merging ours would double it.
      className={asChild ? className : cn(triggerVariants({ variant, size }), className)}
      render={stateRender('button', openState, slot.render)}
      nativeButton={native.nativeButton}
    >
      {slot.children}
    </MenuPrimitive.Trigger>
  );
});
DropdownMenuTrigger.displayName = 'DropdownMenuTrigger';

/**
 * The panel props a drawer has no use for: placement, focus return and the
 * dismiss hooks belong to the anchored panel. The rest (`style`, `data-*`,
 * handlers) reach the drawer.
 */
function drawerPanelProps({
  asChild: _asChild,
  forceMount: _forceMount,
  loop: _loop,
  container: _container,
  onCloseAutoFocus: _onCloseAutoFocus,
  onOpenAutoFocus: _onOpenAutoFocus,
  onEscapeKeyDown: _onEscapeKeyDown,
  onPointerDownOutside: _onPointerDownOutside,
  onFocusOutside: _onFocusOutside,
  onInteractOutside: _onInteractOutside,
  ...rest
}: MenuContentProps) {
  return splitPosition(rest).rest;
}

// No padding of its own: the panel's `p-1` is the only inset, so a grouped
// row is exactly as wide as an ungrouped one.
const DropdownMenuGroup = viewportPart<React.ComponentPropsWithoutRef<'div'>, HTMLDivElement>(
  MenuGroup,
  DrawerGroup,
  'DropdownMenuGroup',
);

const DropdownMenuPortal = MenuPortalPassthrough;

function DropdownMenuSub(props: React.ComponentProps<typeof MenuSub>) {
  const drawer = React.useContext(DrawerModeContext);
  return drawer ? <DrawerSub {...props} /> : <MenuSub {...props} />;
}

const DropdownMenuRadioGroup = viewportPart<
  React.ComponentPropsWithoutRef<typeof MenuRadioGroup>,
  HTMLDivElement
>(MenuRadioGroup, DrawerRadioGroup, 'DropdownMenuRadioGroup');

const DropdownMenuSubTrigger = viewportPart<
  React.ComponentPropsWithoutRef<ReturnType<typeof makeMenuSubTrigger>>,
  HTMLDivElement
>(makeMenuSubTrigger(), DrawerSubTrigger, 'DropdownMenuSubTrigger');

const DropdownMenuSubContent = React.forwardRef<HTMLDivElement, MenuContentProps>(
  // `side` and `align` are accepted and unused: a submenu opens on the inline
  // edge of its trigger. They previously selected a `slide-in-from-*` class;
  // that was the enter animation, which no dropdown panel has any more.
  ({ className, side: _side, align: _align, sideOffset = 5, ...props }, ref) => {
    const drawer = React.useContext(DrawerModeContext);
    if (drawer) {
      return <DrawerSubContent ref={ref} className={className} {...drawerPanelProps(props)} />;
    }
    return (
      <MenuContentImpl
        ref={ref}
        Positioner={MenuPrimitive.Positioner}
        varName="dropdown-menu"
        {...props}
        sideOffset={sideOffset}
        className={cn(DROPDOWN_PANEL, className)}
      />
    );
  },
);
DropdownMenuSubContent.displayName = 'DropdownMenuSubContent';

const DropdownMenuContent = React.forwardRef<HTMLDivElement, MenuContentProps>(
  ({ className, sideOffset = 4, ...props }, ref) => {
    const drawer = React.useContext(DrawerModeContext);
    if (drawer) {
      return <DrawerMenuContent ref={ref} className={className} {...drawerPanelProps(props)} />;
    }
    return (
      <MenuContentImpl
        ref={ref}
        Positioner={MenuPrimitive.Positioner}
        varName="dropdown-menu"
        {...props}
        sideOffset={sideOffset}
        className={cn(DROPDOWN_PANEL, className)}
      />
    );
  },
);
DropdownMenuContent.displayName = 'DropdownMenuContent';

const MenuItemPart = makeMenuItem();
const DropdownMenuItem = viewportPart<
  React.ComponentPropsWithoutRef<typeof MenuItemPart>,
  HTMLDivElement
>(MenuItemPart, DrawerItem, 'DropdownMenuItem');

const MenuCheckboxPart = makeMenuCheckboxItem();
const DropdownMenuCheckboxItem = viewportPart<
  React.ComponentPropsWithoutRef<typeof MenuCheckboxPart>,
  HTMLDivElement
>(MenuCheckboxPart, DrawerCheckboxItem, 'DropdownMenuCheckboxItem');

const MenuRadioPart = makeMenuRadioItem();
const DropdownMenuRadioItem = viewportPart<
  React.ComponentPropsWithoutRef<typeof MenuRadioPart>,
  HTMLDivElement
>(MenuRadioPart, DrawerRadioItem, 'DropdownMenuRadioItem');

const MenuLabelPart = makeMenuLabel();
const DropdownMenuLabel = viewportPart<
  React.ComponentPropsWithoutRef<typeof MenuLabelPart>,
  HTMLDivElement
>(MenuLabelPart, DrawerLabel, 'DropdownMenuLabel');

const MenuSeparatorPart = makeMenuSeparator();
const DropdownMenuSeparator = viewportPart<
  React.ComponentPropsWithoutRef<typeof MenuSeparatorPart>,
  HTMLDivElement
>(MenuSeparatorPart, DrawerSeparator, 'DropdownMenuSeparator');

const DropdownMenuShortcut = ({ className, ...props }: React.HTMLAttributes<HTMLSpanElement>) => {
  return <span className={cn(MENU_SHORTCUT, className)} {...props} />;
};
DropdownMenuShortcut.displayName = 'DropdownMenuShortcut';

export {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
};
