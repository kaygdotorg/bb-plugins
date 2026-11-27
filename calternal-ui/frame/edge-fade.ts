/**
 * Edge fades for scrollers whose top and bottom bars float over the content (kayg: "a progressive fade for
 * the content going under the footer, starting at the top of the footer and ending at its bottom"; the same
 * under the header). A reusable CSS generator: give it the scroller, the rows that should fade, and the
 * heights of the bars over the top and bottom edges.
 *
 * Why per row, not a mask: the bars live INSIDE the scroller (bb's DOM; moving them out would mean moving
 * bb's nodes), and a mask on the scroller would fade the bars themselves too.
 *
 * Each row animates its own OPACITY on one view timeline whose scrollport is inset by the bars: it fades in
 * as it rises out from under the bottom bar (its "entry" range) and out as it slides under the top bar (its
 * "exit" range); keyframes placed on those named ranges, one animation per row. Opacity on a scroll timeline
 * runs on the compositor, off the main thread. (Until 2026-11-27 it was two animations per row on registered
 * custom properties multiplied into the opacity: those can't be composited, so every scroll frame restyled
 * ~100 animations on the main thread; kayg measured it as sidebar scroll jank on a MacBook Pro.)
 *
 * Off where scroll-driven animations or range keyframes aren't supported (Safari < 26), and with reduced
 * motion: rows then simply don't fade (the bars stay readable: they float, they don't cover).
 */
import { R } from "./selectors";

export interface EdgeFade {
  /** A unique name (keyframes are named after it). */
  name: string;
  /** The scroll container. */
  scroller: string;
  /** The rows inside it that fade (keep them row-sized: a tall block would fade as a whole). */
  rows: string;
  /** CSS lengths of the bars over the top and bottom edges. Leave one out for an edge without a bar. */
  top?: string;
  bottom?: string;
}

export function edgeFadeCSS(f: EdgeFade): string {
  if (!f.top && !f.bottom) return "";
  // Progressive, not linear: a row is at a third when its middle (its text) reaches the bar's inner edge, and
  // gone once it is wholly under the bar, so whatever the bar holds (wordmark, pills, composer) sits on clear.
  const frames = [
    f.bottom ? "entry 0% { opacity: 0; } entry 50% { opacity: 0.35; } entry 100% { opacity: 1; }" : "",
    f.top ? "exit 0% { opacity: 1; } exit 50% { opacity: 0.35; } exit 100% { opacity: 0; }" : "",
  ].join(" ");
  const rows = `${f.scroller} :is(${f.rows})`;
  return `
@supports (animation-timeline: view()) and (animation-range: entry 0%) {
  @media (prefers-reduced-motion: no-preference) {
    @keyframes cf-edge-${f.name} { ${frames} }
    ${rows} {
      animation: cf-edge-${f.name} linear both;
      animation-timeline: view(block ${f.top ?? "0px"} ${f.bottom ?? "0px"});
    }
    /* calm.ts pauses animations while bb is unfocused; these only follow the scroll position. */
    ${R}[data-cf-asleep] ${rows.replace(R, "").trim()} { animation-play-state: running !important; }
  }
}
`;
}
