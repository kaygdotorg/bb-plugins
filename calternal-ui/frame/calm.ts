/**
 * Keeps an idle bb idle (kayg, 2026-11-27: "why did bb start lagging"; measured on a MacBook Pro with
 * ProMotion: a thread view kept the machine warm while it sat idle with child jobs running).
 *
 * 1. Working spinners rest. bb gives every working thread row an infinite 1s spin (svg.animate-spin
 *    [aria-label="Thread working"]): 15 of them at once with 15 jobs, so the page was never still and the
 *    compositor drew up to 120 frames a second for as long as any job ran. Each now turns twice when it
 *    appears and then stops on bb's own glyph, which still reads as "working"; nothing on the page moves
 *    forever.
 * 2. Nothing animates while bb isn't looked at. While the page is hidden or the window isn't focused, every
 *    CSS animation is paused (html[data-cf-asleep]); they resume where they were on return. The scroll-linked
 *    edge fades are exempt (edge-fade.ts): they don't tick on their own, and a wheel can scroll an unfocused
 *    window.
 */
import { R } from "./selectors";

export const CALM_CSS = `
${R} svg.animate-spin[aria-label="Thread working"] { animation-iteration-count: 2 !important; }
${R}[data-cf-asleep] *, ${R}[data-cf-asleep] *::before, ${R}[data-cf-asleep] *::after { animation-play-state: paused !important; }
`;

export function mountCalm(): () => void {
  const root = document.documentElement;
  const update = () => root.toggleAttribute("data-cf-asleep", document.visibilityState !== "visible" || !document.hasFocus());
  update();
  document.addEventListener("visibilitychange", update);
  window.addEventListener("focus", update);
  window.addEventListener("blur", update);
  return () => {
    document.removeEventListener("visibilitychange", update);
    window.removeEventListener("focus", update);
    window.removeEventListener("blur", update);
    root.removeAttribute("data-cf-asleep");
  };
}
