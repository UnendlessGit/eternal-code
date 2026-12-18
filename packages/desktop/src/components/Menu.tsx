import { AnimatePresence, motion } from "motion/react";
import { Check, ChevronRight, ChevronsUpDown } from "lucide-react";
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { keyLabel } from "../keys";

type Place = "top-start" | "top-end" | "bottom-start" | "bottom-end";

const MenuContext = createContext<{ close: () => void } | null>(null);
/** Menus open right now, oldest first: a dropdown inside a popover sits above it. */
const openMenus: Array<React.RefObject<HTMLDivElement | null>> = [];
const pop = { type: "spring" as const, stiffness: 900, damping: 48, mass: 0.6 };

/** Nudges a floating box back inside the window after it renders. */
function useKeepInView(ref: React.RefObject<HTMLDivElement | null>, deps: unknown[]) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.translate = "";
    const r = el.getBoundingClientRect();
    let dx = 0;
    let dy = 0;
    if (r.right > window.innerWidth - 8) dx = window.innerWidth - 8 - r.right;
    if (r.left + dx < 8) dx = 8 - r.left;
    if (r.bottom > window.innerHeight - 8) dy = window.innerHeight - 8 - r.bottom;
    if (r.top + dy < 8) dy = 8 - r.top;
    if (dx || dy) el.style.translate = `${dx}px ${dy}px`;
  }, deps); // eslint-disable-line react-hooks/exhaustive-deps
}

function focusables(menu: HTMLElement): HTMLButtonElement[] {
  return [...menu.querySelectorAll<HTMLButtonElement>(":scope > .menu-item:not(:disabled), :scope > .mi-wrap > .menu-item:not(:disabled)")];
}

function onMenuKey(e: KeyboardEvent<HTMLDivElement>, close: () => void) {
  const menu = e.currentTarget;
  const items = focusables(menu);
  const index = items.indexOf(document.activeElement as HTMLButtonElement);
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    e.stopPropagation();
    const next = e.key === "ArrowDown" ? (index + 1) % items.length : (index - 1 + items.length) % items.length;
    items[next < 0 ? 0 : next]?.focus();
  } else if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    close();
  } else if (/^[a-z0-9]$/i.test(e.key) && !e.metaKey && !e.ctrlKey && !(e.target instanceof HTMLInputElement)) {
    const hit = items.find((item) => item.dataset.key?.toLowerCase() === e.key.toLowerCase());
    if (hit) {
      e.preventDefault();
      e.stopPropagation();
      hit.click();
    }
  } else if (e.key === "Backspace" && !(e.target instanceof HTMLInputElement)) {
    const hit = items.find((item) => item.dataset.key === "⌫");
    if (hit) {
      e.preventDefault();
      hit.click();
    }
  }
}

/**
 * A dropdown menu anchored to its trigger (wrap both in an element with class "anchor").
 * It renders in a layer above the app, so scrolling lists and panels never clip it.
 */
export function Menu({ open, onClose, place = "bottom-start", width, className, children }: {
  open: boolean;
  onClose: () => void;
  place?: Place;
  width?: number;
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const marker = useRef<HTMLSpanElement>(null);
  const [pos, setPos] = useState<React.CSSProperties | null>(null);
  const [v, h] = place.split("-") as ["top" | "bottom", "start" | "end"];

  const [flipped, setFlipped] = useState(false);
  const placeRef = useRef<() => void>(() => {});
  const up = flipped ? v !== "top" : v === "top";
  useLayoutEffect(() => {
    if (!open) {
      setFlipped(false);
      return;
    }
    const place = () => {
      const anchor = marker.current?.parentElement;
      if (!anchor) return;
      const r = anchor.getBoundingClientRect();
      setPos({
        ...(up ? { bottom: window.innerHeight - r.top + 6 } : { top: r.bottom + 6 }),
        ...(h === "start" ? { left: r.left } : { right: window.innerWidth - r.right }),
      });
    };
    place();
    placeRef.current = place;
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, up, h]);
  // Open the other way when there isn't room on the preferred side.
  useLayoutEffect(() => {
    const el = ref.current;
    const anchor = marker.current?.parentElement;
    if (!open || !el || !anchor || flipped) return;
    const height = el.offsetHeight;
    const r = anchor.getBoundingClientRect();
    const below = window.innerHeight - r.bottom - 14;
    const above = r.top - 14;
    if (v === "bottom" && height > below && above > below) setFlipped(true);
    if (v === "top" && height > above && below > above) setFlipped(true);
  }, [open, pos, flipped, v]);

  useEffect(() => {
    if (!open) return;
    const anchor = () => marker.current?.parentElement;
    openMenus.push(ref);
    const down = (e: MouseEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target) || anchor()?.contains(target)) return;
      // A dropdown opened from inside this menu is part of it.
      const above = openMenus.slice(openMenus.indexOf(ref) + 1);
      if (above.some((m) => m.current?.contains(target))) return;
      onClose();
    };
    const key = (e: globalThis.KeyboardEvent) => {
      // Escape closes the top menu only.
      if (e.key === "Escape" && openMenus[openMenus.length - 1] === ref) {
        e.preventDefault();
        onClose();
      }
    };
    // When the list holding the trigger scrolls, the menu follows it; it closes once the trigger is out of sight.
    const scroll = (e: Event) => {
      const target = e.target as Node;
      const a = anchor();
      if (!a || ref.current?.contains(target) || !target.contains?.(a)) return;
      const r = a.getBoundingClientRect();
      if (r.bottom < 0 || r.top > window.innerHeight) onClose();
      else placeRef.current();
    };
    window.addEventListener("mousedown", down);
    window.addEventListener("keydown", key, true);
    window.addEventListener("scroll", scroll, true);
    requestAnimationFrame(() => ref.current?.focus({ preventScroll: true }));
    return () => {
      openMenus.splice(openMenus.indexOf(ref), 1);
      window.removeEventListener("mousedown", down);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("scroll", scroll, true);
    };
  }, [open, onClose]);
  useKeepInView(ref, [open, pos]);

  const style: React.CSSProperties = {
    position: "fixed",
    zIndex: 1000,
    ...pos,
    transformOrigin: `${up ? "bottom" : "top"} ${h === "start" ? "left" : "right"}`,
    ...(width ? { width } : {}),
  };
  return (
    <>
      <span ref={marker} hidden />
      {createPortal(
        <AnimatePresence>
          {open && pos && (
            <MenuContext.Provider value={{ close: onClose }}>
              <motion.div
                ref={ref}
                role="menu"
                tabIndex={-1}
                className={`menu${className ? ` ${className}` : ""}`}
                style={style}
                onKeyDown={(e) => {
                  onMenuKey(e, onClose);
                  // Keys pressed in a menu never reach the menu or screen behind it.
                  e.stopPropagation();
                }}
                onClick={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onContextMenu={(e) => e.stopPropagation()}
                initial={{ opacity: 0, scale: 0.97, y: up ? 4 : -4 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.98, transition: { duration: 0.08 } }}
                transition={pop}
              >
                {children}
              </motion.div>
            </MenuContext.Provider>
          )}
        </AnimatePresence>,
        document.body,
      )}
    </>
  );
}

export function MenuItem({
  label,
  icon,
  hint,
  right,
  checked,
  shortcut,
  danger,
  disabled,
  desc,
  keepOpen,
  onSelect,
  submenu,
  subWidth,
}: {
  label: ReactNode;
  icon?: ReactNode;
  hint?: ReactNode;
  right?: ReactNode;
  checked?: boolean;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  desc?: ReactNode;
  keepOpen?: boolean;
  onSelect?: () => void;
  submenu?: ReactNode;
  subWidth?: number;
}) {
  const ctx = useContext(MenuContext);
  const [subOpen, setSubOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const subRef = useRef<HTMLDivElement>(null);
  const [side, setSide] = useState<"right" | "left">("right");
  const itemRef = useRef<HTMLButtonElement>(null);
  useKeepInView(subRef, [subOpen, side]);

  const openSub = (delay = 70) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const r = itemRef.current?.getBoundingClientRect();
      if (r) setSide(r.right + (subWidth ?? 240) + 12 > window.innerWidth ? "left" : "right");
      setSubOpen(true);
    }, delay);
  };
  const closeSub = (delay = 140) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setSubOpen(false), delay);
  };
  useEffect(() => () => clearTimeout(timer.current), []);

  const button = (
    <button
      ref={itemRef}
      type="button"
      role="menuitem"
      className={`menu-item${danger ? " danger" : ""}${desc ? " tall" : ""}`}
      disabled={disabled}
      data-key={shortcut}
      aria-haspopup={submenu ? "menu" : undefined}
      aria-expanded={submenu ? subOpen : undefined}
      onKeyDown={(e) => {
        if (submenu && (e.key === "ArrowRight" || e.key === "Enter")) {
          e.preventDefault();
          e.stopPropagation();
          openSub(0);
          setTimeout(() => subRef.current && focusables(subRef.current)[0]?.focus(), 30);
        }
      }}
      onClick={() => {
        if (submenu) {
          openSub(0);
          return;
        }
        onSelect?.();
        if (!keepOpen) ctx?.close();
      }}
    >
      {icon && <span className="mi-ico">{icon}</span>}
      <span style={{ minWidth: 0, display: "flex", flexDirection: "column" }}>
        <span className="mi-label">
          {label}
          {hint && <span className="mi-hint"> {hint}</span>}
        </span>
        {desc && <span className="mi-desc">{desc}</span>}
      </span>
      <span className="mi-right">
        {typeof right === "string" ? keyLabel(right) : right}
        {checked && <Check size={15} className="mi-check" />}
        {shortcut && !submenu && <span className="mi-key">{shortcut}</span>}
        {submenu && <ChevronRight size={14} />}
      </span>
    </button>
  );
  if (!submenu) return button;
  return (
    <div className="mi-wrap" style={{ position: "relative" }} onMouseEnter={() => openSub()} onMouseLeave={() => closeSub()}>
      {button}
      <AnimatePresence>
        {subOpen && (
          <MenuContext.Provider value={{ close: () => ctx?.close() }}>
            <motion.div
              ref={subRef}
              role="menu"
              tabIndex={-1}
              className="menu sub"
              style={{ [side === "right" ? "left" : "right"]: "calc(100% + 8px)", width: subWidth ?? 240 }}
              onKeyDown={(e) => {
                if (e.key === "ArrowLeft" || e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setSubOpen(false);
                  itemRef.current?.focus();
                  return;
                }
                onMenuKey(e, () => setSubOpen(false));
              }}
              initial={{ opacity: 0, x: side === "right" ? -4 : 4 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, transition: { duration: 0.06 } }}
              transition={pop}
            >
              {submenu}
            </motion.div>
          </MenuContext.Provider>
        )}
      </AnimatePresence>
    </div>
  );
}

export const MenuSeparator = () => <div className="menu-sep" role="separator" />;
export const MenuLabel = ({ children }: { children: ReactNode }) => <div className="menu-label">{children}</div>;
export const MenuNote = ({ children }: { children: ReactNode }) => <div className="menu-note">{children}</div>;

/** Trigger button + menu with shared open state. */
export function useMenu() {
  const [open, setOpen] = useState(false);
  return {
    open,
    setOpen,
    close: () => setOpen(false),
    trigger: { "data-menu-trigger": "", "aria-haspopup": "menu" as const, "aria-expanded": open, onClick: () => setOpen((v) => !v) },
  };
}

/** A compact dropdown: the current value, and a menu of choices when clicked. */
export function Select<T extends string | number>({ value, options, onChange, label, disabled, place = "bottom-end" }: {
  value: T;
  options: Array<{ value: T; label: string; desc?: string }>;
  onChange: (v: T) => void;
  label: string;
  disabled?: boolean;
  place?: Place;
}) {
  const menu = useMenu();
  const current = options.find((o) => o.value === value);
  return (
    <span className="anchor">
      <button className="select" {...menu.trigger} aria-label={label} disabled={disabled} style={disabled ? { opacity: 0.5 } : undefined}>
        {current?.label ?? String(value)}
        <ChevronsUpDown size={13} color="var(--ink-4)" />
      </button>
      <Menu open={menu.open} onClose={menu.close} place={place} width={options.some((o) => o.desc) ? 280 : Math.max(150, ...options.map((o) => o.label.length * 8 + 70))}>
        {options.map((o) => (
          <MenuItem key={String(o.value)} label={o.label} desc={o.desc} checked={o.value === value} onSelect={() => onChange(o.value)} />
        ))}
      </Menu>
    </span>
  );
}
