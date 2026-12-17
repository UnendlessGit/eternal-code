import { AnimatePresence, animate, motion, useMotionValue, useTransform } from "motion/react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import fieldUrl from "../assets/field.svg";
import type { SessionStatus } from "../../shared/api";

export function DotLoader({ small, white }: { small?: boolean; white?: boolean }) {
  // A 3×3 dot-matrix wave, the app's "working" signal.
  const delays = [0, 0.1, 0.2, 0.1, 0.2, 0.3, 0.2, 0.3, 0.4];
  return (
    <span className={`dot-loader${small ? " small" : ""}${white ? " white" : ""}`} aria-hidden="true">
      {delays.map((d, i) => (
        <i key={i} style={{ animationDelay: `${d}s` }} />
      ))}
    </span>
  );
}

export function StatusDot({ status }: { status: SessionStatus | undefined }) {
  return <span className={`status-dot ${status ?? "idle"}`} aria-hidden="true" />;
}

export function PatternBackground({ level, style }: { level: "subtle" | "bold"; style?: React.CSSProperties }) {
  return <img src={fieldUrl} alt="" aria-hidden="true" className={`pattern-bg ${level}`} style={style} draggable={false} />;
}

/** A number that rolls to its new value. */
export function RollingNumber({ value, format }: { value: number; format: (n: number) => string }) {
  const mv = useMotionValue(value);
  const text = useTransform(mv, (v) => format(v));
  const [shown, setShown] = useState(format(value));
  useEffect(() => text.on("change", setShown), [text]);
  useEffect(() => {
    const controls = animate(mv, value, { duration: 0.45, ease: [0.22, 1, 0.36, 1] });
    return () => controls.stop();
  }, [mv, value]);
  return <>{shown}</>;
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (value: T) => void;
  label: string;
}) {
  const id = useId();
  return (
    <div className="segmented" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} role="radio" aria-checked={o.value === value} className={o.value === value ? "on" : ""} onClick={() => onChange(o.value)}>
          {o.value === value && <motion.span layoutId={`seg-${id}`} className="seg-bg" transition={{ type: "spring", stiffness: 700, damping: 45 }} />}
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Toggle({ on, onChange, label }: { on: boolean; onChange: (on: boolean) => void; label: string }) {
  return (
    <button role="switch" aria-checked={on} aria-label={label} className={`toggle${on ? " on" : ""}`} onClick={() => onChange(!on)}>
      <i />
    </button>
  );
}

type Place = "top-start" | "top-end" | "bottom-start" | "bottom-end";

/** A menu anchored to its trigger. Closes on outside click and Escape. */
export function Popover({
  open,
  onClose,
  place = "top-start",
  children,
  width,
}: {
  open: boolean;
  onClose: () => void;
  place?: Place;
  children: ReactNode;
  width?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node) && !(e.target as HTMLElement).closest("[data-popover-trigger]")) onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("mousedown", down);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("mousedown", down);
      window.removeEventListener("keydown", key, true);
    };
  }, [open, onClose]);
  const [vertical, horizontal] = place.split("-") as ["top" | "bottom", "start" | "end"];
  const style: React.CSSProperties = {
    [vertical === "top" ? "bottom" : "top"]: "calc(100% + 8px)",
    [horizontal === "start" ? "left" : "right"]: 0,
    ...(width ? { width } : {}),
    ["--origin" as string]: `${vertical === "top" ? "bottom" : "top"} ${horizontal === "start" ? "left" : "right"}`,
  };
  return (
    <AnimatePresence>
      {open && (
        <motion.div
          ref={ref}
          className="popover"
          style={style}
          initial={{ opacity: 0, scale: 0.96, y: vertical === "top" ? 6 : -6 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.97, y: vertical === "top" ? 4 : -4, transition: { duration: 0.12 } }}
          transition={{ type: "spring", stiffness: 600, damping: 36 }}
          role="menu"
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** Height-animated disclosure. */
export function Collapse({ open, children }: { open: boolean; children: ReactNode }) {
  return (
    <AnimatePresence initial={false}>
      {open && (
        <motion.div
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: "auto", opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={{ height: { type: "spring", stiffness: 760, damping: 52 }, opacity: { duration: 0.12 } }}
          style={{ overflow: "hidden" }}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** Keeps a scroll container pinned to the bottom while content grows, unless the user scrolled up. */
export function useStickToBottom(dep: unknown) {
  const ref = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);
  const stuck = useRef(true);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onScroll = () => {
      const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      stuck.current = near;
      setAtBottom(near);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && stuck.current) el.scrollTop = el.scrollHeight;
  }, [dep]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Content that grows on its own (expanding steps, images) keeps the view pinned too.
    const observer = new ResizeObserver(() => {
      if (stuck.current) el.scrollTop = el.scrollHeight;
    });
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, []);
  const toBottom = () => {
    const el = ref.current;
    if (!el) return;
    stuck.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };
  return { ref, atBottom, toBottom };
}

export function useElapsed(running: boolean, since: number | undefined) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [running]);
  return since ? Math.max(0, now - since) : 0;
}
