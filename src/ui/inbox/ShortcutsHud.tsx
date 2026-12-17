import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { enterKeyLabel, formatShortcut, isWindows } from "../shared/platform";
import "./shortcutsHud.css";

export interface ShortcutsHudProps {
  open: boolean;
  onClose: () => void;
}

interface ShortcutRow {
  label: string;
  keys: string[];
}

interface ShortcutGroup {
  title: string;
  rows: ShortcutRow[];
}

function getShortcutGroups(): ShortcutGroup[] {
  const win = isWindows();
  return [
    {
      title: "Navigation",
      rows: [
        { label: "Next / previous thread", keys: ["J", "K"] },
        { label: "Previous / next category", keys: ["←", "→"] },
        { label: "Open thread / expand bundle", keys: [enterKeyLabel()] },
        {
          label: "Scroll reader down / up",
          keys: ["Space", formatShortcut({ shift: true, key: "Space" })],
        },
        { label: "Go to Inbox", keys: win ? ["G I"] : ["⌘1", "G I"] },
        { label: "Go to Calendar", keys: win ? ["G C"] : ["⌘2", "G C"] },
        { label: "Go to Drafts", keys: ["G D"] },
        { label: "Go to Snoozed", keys: ["G B"] },
        { label: "Go to Archived", keys: ["G A"] },
        { label: "Go to Starred", keys: ["G S"] },
        { label: "All Inbox", keys: ["0"] },
        { label: "Inbox tabs (Primary–Updates)", keys: ["1–4"] },
        { label: "Needs Reply / Forums / Spam", keys: ["5", "6", "9"] },
        {
          label: "Updates sub-labels (All, Receipts–Notifications)",
          keys: ["[", "]", win ? "Alt+0–4" : "⌥0–⌥4"],
        },
        { label: "Switch account", keys: [win ? "Ctrl+0–9" : "⌃0–⌃9"] },
        { label: "Cycle space", keys: [formatShortcut({ ctrl: true, key: "`" })] },
        { label: "Search local mail", keys: win ? ["/", "Ctrl+F"] : ["/"] },
      ],
    },
    {
      title: "Triage",
      rows: [
        { label: "Archive", keys: ["E"] },
        {
          label: "Sweep inbox",
          keys: [formatShortcut({ shift: true, key: "E" })],
        },
        { label: "Snooze", keys: ["B"] },
        { label: "Timeblock on Calendar", keys: ["T"] },
        { label: "Toggle Calendar Peek", keys: ["P"] },
        { label: "Trash", keys: ["Delete", "D"] },
        { label: "Move to category", keys: ["V"] },
        { label: "Star / unstar", keys: ["S"] },
        { label: "Mark read / unread", keys: ["U"] },
        { label: "Toggle select thread", keys: ["X"] },
        {
          label: "Extend selection",
          keys: [
            formatShortcut({ shift: true, key: "J" }),
            formatShortcut({ shift: true, key: "K" }),
          ],
        },
        {
          label: "Select all in view",
          keys: [formatShortcut({ mod: true, key: "A" })],
        },
        { label: "Undo last action", keys: ["Z"] },
        { label: "Clear selection / close", keys: ["Esc"] },
      ],
    },
    {
      title: "Compose",
      rows: [
        { label: "Compose new message", keys: ["C"] },
        { label: "Reply", keys: ["R"] },
        { label: "Reply all", keys: ["A"] },
        { label: "Forward", keys: ["F"] },
        { label: "Drafts: next / previous draft", keys: ["J", "K"] },
        { label: "Drafts: resume / review draft", keys: [enterKeyLabel()] },
        { label: "Drafts: delete draft", keys: ["#"] },
        { label: "Drafts: undo delete / undo send", keys: ["Z"] },
      ],
    },
    {
      title: "Workspace",
      rows: [
        {
          label: "Command Palette",
          keys: [formatShortcut({ mod: true, key: "K" })],
        },
        {
          label: "Sync now",
          keys: win
            ? [formatShortcut({ mod: true, key: "R" }), "F5"]
            : [formatShortcut({ mod: true, key: "R" })],
        },
        {
          label: "Settings & Privacy",
          keys: [formatShortcut({ mod: true, key: "," })],
        },
        { label: "Toggle light / dark", keys: ["L"] },
        { label: "Show original colors", keys: ["H"] },
        {
          label: "Toggle sidebar",
          keys: [formatShortcut({ mod: true, alt: true, key: "S" })],
        },
        {
          label: "Reveal sidebar shortcut hints",
          keys: [win ? "Hold Ctrl" : "Hold ⌃"],
        },
        { label: "Keyboard shortcuts", keys: ["?"] },
      ],
    },
  ];
}

export function ShortcutsHud({ open, onClose }: ShortcutsHudProps) {
  const shortcutGroups = getShortcutGroups();
  const [present, setPresent] = useState(open);
  const overlayRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);

  const prefersReducedMotion = () =>
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const restoreFocus = () => {
    const focused = document.activeElement;
    const prev = previousFocus.current;
    previousFocus.current = null;
    const focusInOverlay = Boolean(focused && overlayRef.current?.contains(focused));
    const prevUsable = Boolean(
      prev &&
        prev !== document.body &&
        prev.isConnected &&
        !prev.closest("[inert], .is-exiting, [hidden]"),
    );
    if (prevUsable && (!focused || focused === document.body || focusInOverlay)) {
      prev!.focus({ preventScroll: true });
    }
    if (
      document.activeElement instanceof HTMLElement &&
      overlayRef.current?.contains(document.activeElement)
    ) {
      document.activeElement.blur();
    }
  };

  useLayoutEffect(() => {
    if (open && !wasOpen.current) {
      previousFocus.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setPresent(true);
      dialogRef.current?.focus({ preventScroll: true });
    } else if (!open && wasOpen.current) {
      restoreFocus();
      if (prefersReducedMotion()) {
        setPresent(false);
      }
    }
    wasOpen.current = open;
  }, [open]);

  useLayoutEffect(() => {
    if (open && present) {
      dialogRef.current?.focus({ preventScroll: true });
    }
  }, [open, present]);

  useEffect(() => {
    if (open || !present) return;
    const timer = window.setTimeout(() => setPresent(false), 220);
    return () => window.clearTimeout(timer);
  }, [open, present]);

  useEffect(
    () => () => {
      if (wasOpen.current) restoreFocus();
    },
    [],
  );

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!open) return;
      if (event.key === "Escape" || event.key === "?") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [open, onClose]);

  if (!open && !present) return null;

  return (
    <div
      ref={overlayRef}
      className={`overlay open shortcuts-hud-overlay ${open ? "is-open" : "is-exiting"}`}
      aria-hidden={!open || undefined}
      inert={!open || undefined}
      onAnimationEnd={(event) => {
        if (!open && event.target === event.currentTarget) {
          setPresent(false);
        }
      }}
      onClick={(event) => {
        if (open && event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="shortcuts-hud surface-glass"
        role="dialog"
        aria-modal="true"
        aria-label="Keyboard Shortcuts"
        tabIndex={-1}
      >
        <div className="shortcuts-hud-header">
          <div className="shortcuts-hud-title-wrap">
            <Icon name="keyboard" size={16} />
            <h2 className="shortcuts-hud-title type-heading">Keyboard Shortcuts</h2>
          </div>
          <div className="shortcuts-hud-header-right">
            <span className="shortcuts-hud-dismiss-hint">
              Press <KeyboardHint>?</KeyboardHint> or <KeyboardHint>Esc</KeyboardHint>
            </span>
            <button
              type="button"
              className="shortcuts-hud-close"
              onClick={onClose}
              aria-label="Close keyboard shortcuts"
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        </div>

        <div className="shortcuts-hud-grid">
          {shortcutGroups.map((group) => (
            <section key={group.title} className="shortcuts-hud-section">
              <h3 className="shortcuts-hud-group-title type-caps">{group.title}</h3>
              <dl className="shortcuts-hud-list">
                {group.rows.map((row) => (
                  <div key={row.label} className="shortcuts-hud-row">
                    <dt className="shortcuts-hud-label">{row.label}</dt>
                    <dd className="shortcuts-hud-keys">
                      {row.keys.map((key) => (
                        <KeyboardHint key={key}>{key}</KeyboardHint>
                      ))}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
