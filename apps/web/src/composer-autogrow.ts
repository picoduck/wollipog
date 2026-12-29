/** Structural surface of the composer textarea used by the auto-grow probe. */
export interface ComposerAutoGrowElement {
  clientWidth: number;
  scrollHeight: number;
  style: { height: string };
  parentElement: { offsetHeight: number; style: { height: string } } | null;
}

/** Whether the browser sizes the composer to its content itself (`field-sizing: content`). */
export function composerFieldSizesToContent(): boolean {
  return typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content");
}

/**
 * Fits the composer textarea to its content, up to the CSS max-height (then it scrolls internally).
 *
 * The `height: auto` measurement probe must not leak into ancestor layout. If the collapsed probe
 * reaches the pane's flex column, the transcript above momentarily grows and the browser clamps
 * its scrollTop; restoring the final height then leaves a bare scroll event with no net viewport
 * resize, which follow-tail can only read as manual reader intent (BUG-017's false pause).
 * Locking the parent box's height for the probe's forced layout confines the collapse to the
 * composer, so the transcript sees exactly one clean resize: the final committed height.
 *
 * Skips while the element has no laid-out width (e.g. a hidden/collapsed column): a scrollHeight
 * read at zero width returns a garbage-tall value; the next keystroke recomputes once visible.
 */
export function resizeComposerToContent(el: ComposerAutoGrowElement): void {
  if (el.clientWidth === 0) return;
  const box = el.parentElement;
  const previousBoxHeight = box ? box.style.height : "";
  if (box) box.style.height = `${box.offsetHeight}px`;
  el.style.height = "auto";
  el.style.height = `${el.scrollHeight}px`;
  if (box) box.style.height = previousBoxHeight;
}

/**
 * Lays out a suggested next message that has the Use button beside it (#5537). One too tall to show whole
 * there takes the box's full width, marked `data-suggestion-wide` for the stylesheet, which moves Use to
 * the control bar, and long words that still wrap too badly to fit there are broken anywhere ("broken").
 * It does so only when that shows it whole; otherwise, as above an open keyboard, it stays beside Use and
 * scrolls. The box's height is locked while they are tried, for the same reason as above.
 */
export function fitComposerSuggestion(box: HTMLElement, text: HTMLElement, hasUse: boolean, grow: () => void): void {
  if (text.clientWidth === 0) return;
  const height = box.style.height;
  box.style.height = `${box.offsetHeight}px`;
  const fits = (wide: string | null) => {
    if (wide === null) box.removeAttribute("data-suggestion-wide");
    else box.setAttribute("data-suggestion-wide", wide);
    grow();
    return text.scrollHeight <= parseFloat(getComputedStyle(text).maxHeight) + 1;
  };
  if (!fits(null) && hasUse && !fits("") && !fits("broken")) fits(null);
  box.style.height = height;
}
