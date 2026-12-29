import { useEffect, useRef } from "react";
import { useStore } from "../store";
import { Glyph } from "./Glyph";

export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  const ref = useRef<HTMLDivElement>(null);

  // Keep toasts in the top layer so they float cleanly above open modal sheets.
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof el.showPopover !== "function") return;
    if (toasts.length > 0) {
      if (!el.matches(":popover-open")) el.showPopover();
    } else if (el.matches(":popover-open")) {
      el.hidePopover();
    }
  }, [toasts.length]);

  return (
    <div ref={ref} className="toasts" popover="manual" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className="toast">
          <Glyph
            shape={toast.tone === "good" ? "dot" : "dash"}
            tone={toast.tone === "good" ? "good" : "bad"}
          />
          {toast.text}
        </div>
      ))}
    </div>
  );
}
