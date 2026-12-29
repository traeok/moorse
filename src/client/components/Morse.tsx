import type { CSSProperties } from "react";
import type { ServicePoint } from "../../shared/types";

export const MORSE_TAKE = 30;

/**
 * A service's recent checks as fixed-width Morse: a centered dot for each answer
 * and a vertical dash for each miss, newest on the right. Every slot has the same
 * width so dashes never shift the strip out of line with stable services.
 * Hidden from screen readers; the row says the same thing in words.
 */
export function Morse({
  history,
  take = MORSE_TAKE,
}: {
  history: readonly ServicePoint[];
  take?: number;
}) {
  const slots = Math.max(0, Math.floor(take));
  const recent = history.length > slots ? history.slice(-slots) : history;
  const empty = Math.max(0, slots - recent.length);
  const placeholders = empty > 0 ? Array.from({ length: empty }, (_, i) => empty - i) : [];

  return (
    <span
      className="morse"
      aria-hidden="true"
      style={slots === MORSE_TAKE ? undefined : ({ "--morse-take": slots } as CSSProperties)}
    >
      {placeholders.map((slot) => (
        <i key={`empty-${slot}`} data-empty="" />
      ))}
      {recent.map((point) => (
        <i key={point.t} data-miss={point.ok ? undefined : ""} />
      ))}
    </span>
  );
}
