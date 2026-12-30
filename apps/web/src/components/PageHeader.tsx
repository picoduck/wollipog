import React, { createContext, Fragment, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { ChevronDownIcon, ChevronLeftIcon, MoreHorizontalIcon, PlusIcon, SearchIcon } from "./Icons.js";
import { ConnectionLine, TryNowButton, useConnectionStatus, useTryNowOffered } from "./ConnectionStatus.js";
import { useAccessibleMenu } from "./interactions.js";
import { MenuItem, MenuSeparator, MenuSurface } from "./Menu.js";
import { PullToRefreshRow } from "./PullToRefresh.js";
import { useIsCompact, useIsMobile } from "./useIsMobile.js";
import { windowDragRegion } from "../desktop-window.js";

/**
 * Page anatomy (docs/design-system.md §4.2, §4.3, §4.5).
 *
 * Every destination renders one `PageHeader` inside its own page container, and every entity page
 * renders one `DetailBar`. Either one owns the page's only `h1`, `#page-title`, which stays
 * focusable only programmatically: the shell's route-change and layout-crossing rescue moves focus
 * there, and §16.1 suppresses the ring on `[tabindex="-1"]`.
 */

export interface PageAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  /** Visible reason or hint; the label stays the accessible name. */
  title?: string;
}

/**
 * The page header's one primary. With `items` it is a menu button: its label and a 14px caret open
 * the shared menu, one two-line item per way to create (§9.1); on phones its quiet `+`, still named
 * by the label, opens the same items as a menu sheet (§15.1).
 */
export type PagePrimaryAction =
  | (PageAction & {
    buttonRef?: Ref<HTMLButtonElement>;
    /** The bare key that also runs it, shown as a keycap on fine pointers (§11.5). */
    shortcut?: string;
    items?: undefined;
  })
  | (Omit<PageAction, "onClick"> & {
    buttonRef?: undefined;
    shortcut?: undefined;
    items: PageMenuButtonItem[];
    onClick?: undefined;
  });

/** What ⋯ hands the item chosen from it (§7.5). */
export interface ActionsMenuChoice {
  /**
   * Opens the same ⋯ again (its sheet on a phone) with focus on the item that was chosen. An item
   * that confirms passes it as the confirmation's Back: `back: { label: "Back to More Actions", run: reopen }`.
   */
  reopen: () => void;
}

export interface PageMenuAction extends Omit<PageAction, "onClick"> {
  /** Called once ⋯ has closed and handed focus back to its trigger. */
  onClick: (choice: ActionsMenuChoice) => void;
  /** Destructive: drawn last, after a separator, in the danger text colour (§3.3). */
  danger?: boolean;
  /** Starts a new group after the preceding visible item. */
  separatorBefore?: boolean;
  /** The item's second line: a folded menu button's description, or why a disabled item is unavailable (§9.1). */
  description?: string;
  /** A checkbox item: its state is a trailing check (§9.1). */
  checked?: boolean;
  /** A plain count in the trailing slot. */
  count?: number;
  /** The 16px leading icon slot (§9.1); a spinner there shows the item's action running. */
  icon?: ReactNode;
}

/** One item of a menu-button secondary: a label and an optional one-line description (§9.1). */
export interface PageMenuButtonItem extends PageAction {
  description?: string;
}

/**
 * A page-header secondary that is on or off (§3.1): a ghost button with `aria-pressed` and a plain
 * count when there is one, which folds into ⋯ as a checked item under its own `menuLabel`.
 */
export interface PageToggleAction extends PageAction {
  pressed: boolean;
  /** Shown after the label only when above zero. */
  count?: number;
  /** The item's label in ⋯, where it has no pressed state to explain it ("Show Snoozed Sessions"). */
  menuLabel?: string;
  variant?: undefined;
  items?: undefined;
}

/**
 * A page-header secondary. `variant: "ghost"` draws it at the ghost weight, for destination-level
 * configuration beside the create and import actions (§3.1). A secondary with `items` is a menu
 * button: its label and a caret open a menu of those items, and when it folds into ⋯ the items
 * appear there individually, in order, instead of as a nested menu.
 */
export type PageSecondaryAction =
  | (PageAction & { variant?: "ghost"; items?: undefined; pressed?: undefined })
  | (Omit<PageAction, "onClick"> & { variant?: "ghost"; items: PageMenuButtonItem[]; onClick?: undefined; pressed?: undefined })
  | PageToggleAction;

/**
 * On phones the page header and the detail bar are the app bar, and it carries a Search icon that
 * opens the command palette (§15.1, #1978). The shell provides the opener only at 760px and below,
 * where the rail has no Search.
 */
const AppBarSearchContext = createContext<(() => void) | undefined>(undefined);

export function AppBarSearchProvider({ onSearch, children }: { onSearch?: () => void; children: ReactNode }) {
  return <AppBarSearchContext.Provider value={onSearch}>{children}</AppBarSearchContext.Provider>;
}

/** The app bar's Search icon (§15.1). */
function AppBarSearch({ onSearch }: { onSearch: () => void }) {
  return (
    <button
      type="button"
      className="icon-btn"
      title="Search"
      aria-label="Search"
      onClick={(event) => {
        // Safari does not focus a clicked button, and the palette returns focus to whatever held it
        // when it opened.
        event.currentTarget.focus();
        onSearch();
      }}
    >
      <SearchIcon />
    </button>
  );
}

/**
 * A header's actions, apart from its title and tabs: what a destination with tabs supplies per tab,
 * so each tab brings its own primary and secondaries to the one header (§3.3, §10.1).
 */
export interface PageHeaderActions {
  /**
   * A view switch (a segmented control) drawn before the secondaries. It never folds into ⋯, and
   * it takes one of the secondaries' visible slots, so one fewer secondary shows beside it.
   */
  controls?: ReactNode;
  /**
   * The one create or import action the destination exists for. On phones it is the app bar's quiet
   * `+`, an `.icon-btn` just before ⋯ (§15.1).
   */
  primary?: PagePrimaryAction;
  /**
   * Secondaries in display order. The two nearest the primary are buttons on the widest header;
   * as the header narrows they move into ⋯ from the left, and on phones all of them are there.
   */
  secondary?: PageSecondaryAction[];
  /** Actions that only ever appear in ⋯. */
  menu?: PageMenuAction[];
}

/** The number of secondaries the widest header shows beside its primary (§3.3). */
export const PAGE_HEADER_VISIBLE_SECONDARIES = 2;

export function PageHeader({
  title,
  description,
  controls,
  primary,
  secondary = [],
  menu = [],
  tabs,
}: PageHeaderActions & {
  title: string;
  /** One line, at most 80 characters, in user terms (§4.2, §17.2). Hidden on phones. */
  description?: string;
  /** Optional underline tabs, drawn as the header's last row. */
  tabs?: ReactNode;
}) {
  const onSearch = useContext(AppBarSearchContext);
  // Slot 1 is the secondary beside the primary. Visibility by slot lives in the stylesheet, where
  // the width tiers and the header's own @container width both apply (§3.3, §15.2). A view switch
  // takes slot 1's budget, the one every desktop width keeps, so the secondaries number from 2 and
  // fold first.
  const lastSlot = secondary.length + (controls ? 1 : 0);
  const slots = secondary.map((action, index) => ({ action, slot: lastSlot - index }));
  const overflow = lastSlot > PAGE_HEADER_VISIBLE_SECONDARIES || menu.length > 0;
  const more = (slots.length > 0 || menu.length > 0) && (
    <ActionsMenu
      key="more"
      className="page-more"
      overflow={overflow ? "always" : String(lastSlot)}
      items={[
        // A menu button folds into ⋯ as its own items, in order: ⋯ never nests a menu.
        ...slots.flatMap(({ action, slot }): ActionsMenuItem[] => action.items
          ? action.items.map((item) => ({ ...item, disabled: action.disabled || item.disabled, slot }))
          : action.pressed !== undefined
          ? [{
            label: action.menuLabel ?? action.label,
            onClick: action.onClick,
            disabled: action.disabled,
            title: action.title,
            checked: action.pressed,
            count: action.count,
            slot,
          }]
          : [{ label: action.label, onClick: action.onClick, disabled: action.disabled, title: action.title, slot }]),
        ...menu,
      ]}
    />
  );
  // On phones the primary is the app bar's `+`, drawn like Search and placed just before ⋯, so the
  // bar reads Search, `+`, ⋯ to the eye and to Tab. Wider, it is the labelled primary after ⋯
  // (§3.3, §15.1). The order lives in the markup, not the stylesheet, so Tab follows what is drawn.
  // The two are one keyed pair, so crossing 760px reorders them and keeps an open menu open.
  const phone = useIsMobile();
  const tryNow = useTryNowOffered();
  const primaryButton = primary?.items ? (
    <PageMenuButton key="primary" action={primary} items={primary.items} variant="primary" />
  ) : primary && (
    <button
      key="primary"
      ref={primary.buttonRef}
      type="button"
      className={phone ? "icon-btn page-primary" : "btn primary page-primary"}
      disabled={primary.disabled}
      title={primary.title ?? (phone ? primary.label : undefined)}
      aria-keyshortcuts={primary.shortcut}
      onClick={primary.onClick}
    >
      <PlusIcon />
      <span className="page-primary-label">{primary.label}</span>
      {primary.shortcut && <kbd className="page-primary-key" aria-hidden="true">{primary.shortcut}</kbd>}
    </button>
  );
  return (
    <>
    <header className="page-header" {...windowDragRegion()}>
      <div className="page-header-row">
        <div className="page-heading">
          <div className="page-title-row">
            <h1 id="page-title" className="page-title" tabIndex={-1}>{title}</h1>
            <ConnectionLine />
          </div>
          {description && <p className="page-desc" title={description}>{description}</p>}
        </div>
        {(tryNow || onSearch || controls || primary || secondary.length > 0 || menu.length > 0) && (
          <div className="page-actions">
            <TryNowButton />
            {onSearch && <AppBarSearch onSearch={onSearch} />}
            {controls && <div className="page-controls">{controls}</div>}
            {slots.filter(({ slot }) => slot <= PAGE_HEADER_VISIBLE_SECONDARIES).map(({ action, slot }) => action.items ? (
              <PageMenuButton key={action.label} action={action} items={action.items} slot={slot} variant={action.variant} />
            ) : (
              <button
                key={action.label}
                type="button"
                className={`btn${action.variant === "ghost" || action.pressed !== undefined ? " ghost" : ""} page-action`}
                data-slot={slot}
                disabled={action.disabled}
                title={action.title}
                aria-pressed={action.pressed}
                // Inline text runs together in a name ("Snoozed2"), so a count joins it in words.
                aria-label={action.pressed !== undefined && (action.count ?? 0) > 0 ? `${action.label}, ${action.count}` : undefined}
                onClick={action.onClick}
              >
                {action.label}
                {action.pressed !== undefined && (action.count ?? 0) > 0 && <span className="count">{action.count}</span>}
              </button>
            ))}
            {phone ? [primaryButton, more] : [more, primaryButton]}
          </div>
        )}
      </div>
      {tabs && <div className="page-tabs">{tabs}</div>}
    </header>
    <PullToRefreshRow />
    </>
  );
}

export interface DetailBarAction extends PageAction {
  /** Drawn before the label; in the compact tier the button shows only this (§15.2). */
  icon?: ReactNode;
  /** Shows only the icon on phones too, where the bar is the app bar (the automation page's Edit
   * pencil, #2968). */
  iconOnPhone?: boolean;
}

/**
 * Below this, a truncated detail-bar title stops being readable, so in the compact tier the status
 * badge gives up its label (to its tooltip) before the title gives up more (§15.2).
 */
export const DETAIL_TITLE_READABLE_PX = 200;

export function DetailBar({
  title,
  backLabel,
  onBack,
  status,
  primary,
  secondary,
  menu = [],
  menuLabel,
  menuSheetTitle,
  hideSearch = false,
  searchInMenu = false,
  controls,
  renderTitle,
}: {
  title: string;
  /** "Back to <Destination>" — the button's accessible name and tooltip. */
  backLabel: string;
  onBack: () => void;
  /** The one status badge, placed right after the title. */
  status?: ReactNode;
  primary?: DetailBarAction;
  secondary?: DetailBarAction;
  /** ⋯ contents. Destructive actions belong only here (§3.3). */
  menu?: PageMenuAction[];
  /** ⋯'s name when it says more than "More Actions" (`ActionsMenu`'s `label`). */
  menuLabel?: string;
  /** Overrides the title shown in the phone action sheet. */
  menuSheetTitle?: string;
  /** Omit global Search on a detail bar that needs the space for entity controls. */
  hideSearch?: boolean;
  /** Fold global Search into ⋯ on phones. */
  searchInMenu?: boolean;
  /** Phone app bar controls that stay visible before ⋯. */
  controls?: ReactNode;
  /** A title that can reveal its full text on touch. Keep the page title ID for route focus. */
  renderTitle?: (title: string) => ReactNode;
}) {
  const compact = useIsCompact();
  const phone = useIsMobile();
  const appBarSearch = useContext(AppBarSearchContext);
  const onSearch = hideSearch ? undefined : appBarSearch;
  const menuSearch = phone && searchInMenu ? onSearch : undefined;
  const actions = menuSearch ? [{ label: "Search", icon: <SearchIcon />, onClick: menuSearch }, ...menu] : menu;
  const headingRef = useRef<HTMLDivElement>(null);
  const hasStatus = Boolean(status);
  // The line takes room from the title, so what fits beside it is measured again.
  const connection = useConnectionStatus().phase;
  const tryNow = useTryNowOffered();
  const phoneTitleIsInteractive = phone && Boolean(renderTitle);
  // Whether the badge is a dot is measured against the full badge, every time, so the answer never
  // depends on the previous one. The attribute is written straight to the DOM inside one layout
  // pass: React does not own it, and nothing paints between taking it off and putting it back.
  // It runs again when its inputs change (#2798): the tier and the title here, the title's room
  // through the heading's one observer, and what the badge shows through its own mutations.
  useLayoutEffect(() => {
    const heading = headingRef.current;
    const badge = heading?.querySelector<HTMLElement>(".detail-bar-status");
    const titleElement = heading?.querySelector<HTMLElement>(".detail-bar-title");
    if (!heading || !badge || !titleElement) return;
    const measure = () => {
      badge.removeAttribute("data-dot");
      badge.removeAttribute("title");
      if (phoneTitleIsInteractive) {
        // The Assistant title opens its tooltip, so it needs at least a square target.
        const { width, height } = titleElement.getBoundingClientRect();
        if (width >= height) return;
      } else {
        if (!compact) return;
        const truncated = titleElement.scrollWidth > titleElement.clientWidth;
        if (!truncated || titleElement.clientWidth >= DETAIL_TITLE_READABLE_PX) return;
      }
      badge.setAttribute("data-dot", "");
      badge.title = badge.textContent ?? "";
    };
    measure();
    let cancelled = false;
    void document.fonts?.ready.then(() => {
      if (!cancelled) measure();
    });
    // The heading takes the bar's free space, so it resizes with the bar and with the actions beside
    // it, but never with the badge, so a collapse cannot re-trigger the observer.
    const resized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    resized?.observe(heading);
    // The status is any node, so a new label or count is read from the DOM rather than from props.
    // Only content is watched: the attributes `measure` writes would otherwise re-trigger it.
    const relabelled = typeof MutationObserver === "undefined" ? null : new MutationObserver(measure);
    relabelled?.observe(badge, { characterData: true, childList: true, subtree: true });
    return () => {
      cancelled = true;
      resized?.disconnect();
      relabelled?.disconnect();
    };
  }, [compact, title, hasStatus, phoneTitleIsInteractive, connection]);
  const action = (item: DetailBarAction, kind: "btn" | "btn primary") => {
    const iconOnly = (compact || (phone && Boolean(item.iconOnPhone))) && Boolean(item.icon);
    return (
      <button
        type="button"
        className={`${kind} detail-bar-action${iconOnly ? " icon-only" : ""}`}
        disabled={item.disabled}
        // An icon-only button's label is its tooltip; a visible reason still wins (§9.3).
        title={item.title ?? (iconOnly ? item.label : undefined)}
        onClick={item.onClick}
      >
        {item.icon}
        <span className="detail-bar-action-label">{item.label}</span>
      </button>
    );
  };
  return (
    <>
    <header className="detail-bar" {...windowDragRegion()}>
      <button type="button" className="icon-btn detail-bar-back" onClick={onBack} title={backLabel} aria-label={backLabel}>
        <ChevronLeftIcon />
      </button>
      <div ref={headingRef} className="detail-bar-heading">
        {renderTitle ? renderTitle(title) : <h1 id="page-title" className="detail-bar-title" tabIndex={-1} title={title}>{title}</h1>}
        {status && <span className="detail-bar-status">{status}</span>}
        <ConnectionLine />
      </div>
      {(tryNow || onSearch || primary || secondary || actions.length > 0 || controls) && (
        <div className="detail-bar-actions">
          <TryNowButton />
          {onSearch && !menuSearch && <AppBarSearch onSearch={onSearch} />}
          {secondary && action(secondary, "btn")}
          {controls}
          {actions.length > 0 && <ActionsMenu label={menuLabel} sheetTitle={menuSheetTitle} items={actions} />}
          {primary && action(primary, "btn primary")}
        </div>
      )}
    </header>
    <PullToRefreshRow />
    </>
  );
}

interface ActionsMenuItem extends PageMenuAction {
  /** A page-header secondary that also has a button; ⋯ lists it only while that button is hidden. */
  slot?: number;
}

/**
 * A menu button (§3.2, §9.1): its label and a caret open the shared MenuSurface with one item per
 * choice. A secondary is a direct child of `.page-actions` with a slot, so the priority+ rules hide
 * it like any other secondary; while hidden, ⋯ lists its items instead. The primary never folds: on
 * phones it is the quiet `+` icon button, its label clipped but still its name and its tooltip, and
 * the menu is a sheet (§15.1).
 */
function PageMenuButton({ action, items, slot, variant }: {
  action: Pick<PageAction, "label" | "disabled" | "title">;
  items: PageMenuButtonItem[];
  slot?: number;
  variant?: "ghost" | "primary";
}) {
  const [open, setOpen] = useState(false);
  const phone = useIsMobile();
  const menu = useAccessibleMenu(open, setOpen, "page-action-menu");
  const { close, triggerRef } = menu;
  // A width change that hides this button (it folded into ⋯) takes its menu with it. Focus that
  // was in the menu moves to ⋯, which now holds the same items, or else to the page title (§16.1).
  useEffect(() => {
    const trigger = triggerRef.current;
    if (!open || !trigger || typeof ResizeObserver === "undefined") return;
    const row = trigger.closest<HTMLElement>(".page-actions");
    const observer = new ResizeObserver(() => {
      if (trigger.getClientRects().length > 0) return;
      const active = trigger.ownerDocument.activeElement;
      const hadFocus = Boolean(active && menu.menuRef.current?.contains(active));
      close(false);
      if (!hadFocus) return;
      const more = row?.querySelector<HTMLElement>(".page-more > .icon-btn");
      (more && more.getClientRects().length > 0 ? more : trigger.ownerDocument.getElementById("page-title"))?.focus();
    });
    observer.observe(trigger);
    if (row) observer.observe(row);
    return () => observer.disconnect();
  }, [open, close, triggerRef, menu.menuRef]);
  return (
    <>
      <button
        ref={menu.triggerRef}
        type="button"
        className={variant === "primary" ? (phone ? "icon-btn page-primary" : "btn primary page-primary")
          : `btn${variant === "ghost" ? " ghost" : ""} page-action`}
        data-slot={slot}
        disabled={action.disabled}
        title={action.title ?? (variant === "primary" && phone ? action.label : undefined)}
        onClick={menu.toggle}
        onKeyDown={menu.onTriggerKeyDown}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menu.menuId : undefined}
      >
        {variant === "primary" ? (
          <>
            <PlusIcon />
            <span className="page-primary-label">{action.label}</span>
            <ChevronDownIcon size={14} className="page-primary-caret" />
          </>
        ) : (
          <>
            {action.label}
            <ChevronDownIcon size={14} />
          </>
        )}
      </button>
      {open && (
        <MenuSurface
          surfaceRef={menu.menuRef}
          anchor={{ trigger: menu.triggerRef }}
          id={menu.menuId}
          label={action.label}
          align="end"
          onDismiss={() => menu.close(true)}
          onKeyDown={menu.onMenuKeyDown}
        >
          {items.map((item) => (
            <MenuItem
              key={item.label}
              description={item.description}
              disabled={item.disabled}
              title={item.title}
              onClick={() => {
                menu.close(false);
                menu.triggerRef.current?.focus();
                item.onClick();
              }}
            >
              {item.label}
            </MenuItem>
          ))}
        </MenuSurface>
      )}
    </>
  );
}

/** Whether a header secondary's own button is showing; the stylesheet hides it by width (§3.3). */
function slotButtonShown(trigger: HTMLElement | null, slot: number): boolean {
  const button = trigger?.closest(".page-actions")?.querySelector<HTMLElement>(`.page-action[data-slot="${slot}"]`);
  return Boolean(button && button.ownerDocument.defaultView?.getComputedStyle(button).display !== "none");
}

/**
 * The ⋯ menu shared by the page header, the detail bar and an in-page header such as the skill
 * detail's (#1962). Destructive items sort last. Each item is called with `reopen`, so a
 * confirmation it opens can bring this menu back as its phone Back (§7.5, #2949).
 *
 * The menu is the shared MenuSurface, portalled: the page header is an inline-size query container,
 * and engines at the build floor that give `container-type` layout containment would make it the
 * containing block of a fixed-position menu and its backdrop.
 */
export function ActionsMenu({ className, overflow = "always", label = "More Actions", sheetTitle, size, items }: {
  className?: string;
  overflow?: string;
  /** The ⋯ button's name and tooltip, and the menu's name: what the actions act on ("Project Actions"). */
  label?: string;
  sheetTitle?: string;
  /** `sm`: a row's ⋯ (§5.2), beside the row's `.btn.sm`. */
  size?: "sm";
  items: ActionsMenuItem[];
}) {
  const [open, setOpen] = useState(false);
  const [, remeasure] = useState(0);
  const menu = useAccessibleMenu(open, setOpen, "page-actions-menu");
  // Read while open, so the list matches the buttons the header is showing right now.
  const shown = open
    ? items.filter((item) => item.slot === undefined || !slotButtonShown(menu.triggerRef.current, item.slot))
    : [];
  const { close, triggerRef, menuRef } = menu;
  // The label of the item a `reopen` brings focus back to. Declared after the menu hook, so this
  // effect runs after its opening focus and moves it from the first item to that one.
  const reopenFocus = useRef<string | null>(null);
  useEffect(() => {
    if (!open) return;
    const label = reopenFocus.current;
    reopenFocus.current = null;
    if (label === null) return;
    // One element per listed item, in the order drawn; an item that has gone or become unavailable
    // since leaves focus where the menu put it.
    const index = ordered.findIndex((item) => item.label === label && !item.disabled);
    const rows = menuRef.current?.querySelectorAll<HTMLElement>(".menu-item");
    if (index >= 0) rows?.[index]?.focus();
    // Only an opening reads the label, against that render's `ordered`.
  }, [open, menuRef]);
  // Whether keyboard focus is in the pop. A width change can drop the focused item from a menu
  // that stays open (its button reappeared); focus then stays in the menu, not on <body>. A layout
  // effect, so it runs in the same commit, before the shell's route and layout focus rescue.
  const focusInMenu = useRef(false);
  // The slot of the item focus was last on: a re-render can remove that item before the observer
  // below runs, and it still needs to know which button now stands for it.
  const focusedSlot = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (!open) {
      focusInMenu.current = false;
      focusedSlot.current = undefined;
      return;
    }
    const pop = menuRef.current;
    if (focusInMenu.current && pop && !pop.contains(pop.ownerDocument.activeElement)) {
      pop.querySelector<HTMLElement>(':is([role="menuitem"], [role="menuitemcheckbox"]):not(:disabled)')?.focus();
    }
  });
  // A width change can show the buttons ⋯ was standing in for, or hide ⋯ itself: re-read the list,
  // and close a menu whose trigger is gone or that has nothing left to offer. Observed on the
  // action row and the trigger rather than on `resize`, which can arrive before the width tiers
  // and the header's container queries have been re-applied.
  useEffect(() => {
    const trigger = triggerRef.current;
    const row = trigger?.closest<HTMLElement>(".page-actions, .detail-bar-actions");
    if (!open || !trigger || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const active = trigger.ownerDocument.activeElement as HTMLElement | null;
      const hadFocus = Boolean(active && menuRef.current?.contains(active)) || focusInMenu.current;
      const slot = focusedSlot.current;
      const triggerShown = trigger.getClientRects().length > 0;
      const orphaned = !triggerShown ||
        !items.some((item) => item.slot === undefined || !slotButtonShown(trigger, item.slot));
      if (!orphaned) {
        remeasure((tick) => tick + 1);
        return;
      }
      close(false);
      if (!hadFocus) return;
      // The focused item is going away with its menu: keep keyboard focus in the header, on the
      // button that now stands for the item, else on ⋯, else on the page title (§16.1).
      const button = slot ? row?.querySelector<HTMLElement>(`.page-action[data-slot="${slot}"]`) : null;
      const target = button && button.getClientRects().length > 0 ? button
        : triggerShown ? trigger
        : trigger.ownerDocument.getElementById("page-title");
      target?.focus();
    });
    observer.observe(trigger);
    if (row) observer.observe(row);
    return () => observer.disconnect();
  }, [open, items, close, triggerRef, menuRef]);
  const ordered = [...shown.filter((item) => !item.danger), ...shown.filter((item) => item.danger)];
  const firstDanger = ordered.findIndex((item) => item.danger);
  const choose = (item: ActionsMenuItem) => {
    menu.close(false);
    menu.triggerRef.current?.focus();
    item.onClick({
      reopen: () => {
        reopenFocus.current = item.label;
        setOpen(true);
      },
    });
  };
  return (
    <div className={`overflow-menu${className ? ` ${className}` : ""}`} data-overflow={overflow}>
      <button
        ref={menu.triggerRef}
        type="button"
        className={size ? `icon-btn ${size}` : "icon-btn"}
        onClick={menu.toggle}
        onKeyDown={menu.onTriggerKeyDown}
        title={label}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menu.menuId}
      >
        <MoreHorizontalIcon />
      </button>
      {open && (
        <MenuSurface
          surfaceRef={menu.menuRef}
          anchor={{ trigger: menu.triggerRef }}
          id={menu.menuId}
          label={label}
          head={sheetTitle ? <div className="menu-head" aria-hidden="true">
            <span className="menu-head-title">{sheetTitle}</span>
          </div> : undefined}
          align="end"
          onDismiss={() => menu.close(true)}
          onFocus={(event) => {
            focusInMenu.current = true;
            focusedSlot.current = (event.target as HTMLElement).dataset.slot;
          }}
          onBlur={(event) => {
            // Only a real move out; a removed item blurs with no related target.
            if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) {
              focusInMenu.current = false;
            }
          }}
          // Tab hands focus back to ⋯ first (useAccessibleMenu), so it continues from the header.
          onKeyDown={menu.onMenuKeyDown}
        >
          {ordered.map((item, index) => (
            <Fragment key={item.label}>
              {index > 0 && (item.separatorBefore || index === firstDanger) && <MenuSeparator />}
              <MenuItem
                role={item.checked === undefined ? "menuitem" : "menuitemcheckbox"}
                checked={item.checked}
                icon={item.icon}
                danger={item.danger}
                data-slot={item.slot}
                disabled={item.disabled}
                title={item.title}
                description={item.description}
                // The trailing slot is decorative, so a count joins the name in words as it shows.
                aria-label={(item.count ?? 0) > 0 ? `${item.label}, ${item.count}` : undefined}
                trail={(item.count ?? 0) > 0 ? <span className="count">{item.count}</span> : undefined}
                onClick={() => choose(item)}
              >
                {item.label}
              </MenuItem>
            </Fragment>
          ))}
        </MenuSurface>
      )}
    </div>
  );
}
