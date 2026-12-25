import { expect, type Locator } from "@playwright/test";
import { verticalHitAreas } from "./hit-area.js";

export interface InlineDisclosureTarget {
  /** Height of the drawn trigger. */
  drawn: number;
  /** Height of the span where a tap lands on the trigger, by `elementFromPoint`. */
  target: number;
  /** Neighbouring controls whose own hit area the trigger's borrowed band meets. */
  overlaps: string[];
  /** Scroll containers the borrowed band makes longer. */
  lengthens: string[];
}

/** Opens or closes a disclosure through its trigger: a `<summary>` or a `button[aria-expanded]`. */
export async function setDisclosureOpen(trigger: Locator, open: boolean): Promise<void> {
  const isOpen = () => trigger.evaluate((element) => element.tagName === "SUMMARY"
    ? (element.parentElement as HTMLDetailsElement).open
    : element.getAttribute("aria-expanded") === "true");
  if ((await isOpen()) !== open) await trigger.click();
  await expect.poll(isOpen).toBe(open);
}

/** Measures one trigger as it stands. The band is the 4px it borrows above and below (§5.5). */
export async function measureInlineDisclosure(trigger: Locator): Promise<InlineDisclosureTarget> {
  // Centred, so no sticky bar or scrollport edge covers the band.
  await trigger.evaluate((element) => element.scrollIntoView({ block: "center" }));
  const [area] = await verticalHitAreas(trigger);
  const overlaps = await trigger.evaluate((element) => {
    const px = (value: string) => Number.parseFloat(value) || 0;
    /** A control's box with any hit area it borrows through a pseudo-element, cut to what its scrollports show. */
    const hitBox = (control: Element) => {
      const rect = control.getBoundingClientRect();
      let { top, right, bottom, left } = rect;
      const own = getComputedStyle(control);
      if (own.position !== "static") {
        for (const pseudo of ["::before", "::after"]) {
          const style = getComputedStyle(control, pseudo);
          if (style.content === "none" || style.position !== "absolute" || style.pointerEvents === "none") continue;
          // A pseudo-element is placed from the padding edge.
          top = Math.min(top, rect.top + px(own.borderTopWidth) + px(style.top));
          left = Math.min(left, rect.left + px(own.borderLeftWidth) + px(style.left));
          right = Math.max(right, rect.right - px(own.borderRightWidth) - px(style.right));
          bottom = Math.max(bottom, rect.bottom - px(own.borderBottomWidth) - px(style.bottom));
        }
      }
      for (let parent = control.parentElement; parent; parent = parent.parentElement) {
        if (getComputedStyle(parent).overflowY === "visible" || parent === document.documentElement) continue;
        const port = parent.getBoundingClientRect();
        top = Math.max(top, port.top);
        bottom = Math.min(bottom, port.bottom);
      }
      return { top, right, bottom, left };
    };
    const box = element.getBoundingClientRect();
    const bands = [[box.top - 4, box.top], [box.bottom, box.bottom + 4]] as const;
    const scope = element.closest('[role="dialog"], [role="alertdialog"]') ?? document;
    const controls = scope.querySelectorAll(
      'button, input, textarea, select, summary, a[href], label, [role="switch"], [tabindex]:not([tabindex="-1"])');
    return [...controls]
      .filter((control) => control !== element && !control.contains(element) && !element.contains(control))
      .filter((control) => control.checkVisibility({ visibilityProperty: true }))
      .filter((control) => {
        const hit = hitBox(control);
        if (hit.bottom <= hit.top || hit.right <= box.left || hit.left >= box.right) return false;
        // Hit areas may meet at an edge; half a pixel absorbs fractional layout.
        return bands.some(([top, bottom]) => hit.bottom > top + 0.5 && hit.top < bottom - 0.5);
      })
      .map((control) => control.getAttribute("aria-label") || control.textContent?.trim() || control.tagName);
  });
  const lengthens = await trigger.evaluate((element) => {
    const scrollers: HTMLElement[] = [];
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      if (/auto|scroll/u.test(getComputedStyle(parent).overflowY)) scrollers.push(parent);
    }
    const withBand = scrollers.map((scroller) => scroller.scrollHeight);
    const style = document.createElement("style");
    style.textContent = ".disclosure.inline > :is(summary, .disclosure-trigger)::after { content: none !important; }";
    document.head.append(style);
    const longer = scrollers.filter((scroller, index) => scroller.scrollHeight < withBand[index]!).map((scroller) => scroller.className);
    style.remove();
    return longer;
  });
  return { drawn: area!.bottom - area!.top, target: area!.hitBottom - area!.hitTop, overlaps, lengthens };
}

/**
 * An inline §5.5 disclosure on a coarse pointer, closed and open: 36px to look, a 44px target from
 * the 4px it borrows above and below (§2.8), none of it taken from a neighbouring control or added to
 * what a scroll container scrolls.
 */
export async function expectInlineDisclosureTarget(trigger: Locator, name: string): Promise<void> {
  for (const open of [false, true]) {
    const state = `${name}, ${open ? "open" : "closed"}`;
    await setDisclosureOpen(trigger, open);
    const { drawn, target, overlaps, lengthens } = await measureInlineDisclosure(trigger);
    expect(drawn, `${state}: drawn at --control-h-sm`).toBeCloseTo(36, 0);
    expect(target, `${state}: a 44px target`).toBeGreaterThanOrEqual(44);
    expect(overlaps, `${state}: controls its borrowed band covers`).toEqual([]);
    expect(lengthens, `${state}: scroll containers its borrowed band makes longer`).toEqual([]);
  }
}
