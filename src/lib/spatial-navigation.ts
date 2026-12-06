/**
 * Minimal geometric spatial navigation for TV remotes (D-pad).
 *
 * Arrow keys move focus to the closest focusable element in that direction,
 * preferring elements on the same row/column. Works with the existing markup:
 * anything natively focusable (links, buttons, inputs) participates, plus
 * elements marked with `data-tv-focusable`. Elements or subtrees marked with
 * `data-tv-skip` are ignored.
 *
 * Kept deliberately small and allocation-light: candidates are only measured
 * on key press, never on scroll or render.
 */

type Direction = "up" | "down" | "left" | "right";

const KEY_TO_DIR: Record<string, Direction> = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
};

const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type=hidden])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "iframe",
  "[tabindex]:not([tabindex='-1'])",
  "[role=button]",
  "[role=tab]",
  "[role=option]",
  "[role=menuitem]",
  "[role=switch]",
  "[data-tv-focusable]",
].join(",");

/** Space reserved for the fixed navbar when scrolling focused items into view. */
const TOP_SAFE_AREA = 96;
const EDGE_MARGIN = 48;

function isVisible(el: HTMLElement, rect: DOMRect) {
  if (rect.width < 2 || rect.height < 2) return false;
  if (el.closest("[data-tv-skip],[inert],[aria-hidden=true]")) return false;
  const style = getComputedStyle(el);
  return style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0";
}

/** Restrict navigation to an open modal/popover/sheet when there is one. */
function getScope(): ParentNode {
  const dialogs = document.querySelectorAll<HTMLElement>(
    "[role=dialog][data-state=open],[role=listbox],[role=menu][data-state=open],[data-radix-popper-content-wrapper]",
  );
  return dialogs.length ? dialogs[dialogs.length - 1] : document;
}

function getCandidates(scope: ParentNode, exclude: Element | null) {
  const out: { el: HTMLElement; rect: DOMRect }[] = [];
  scope.querySelectorAll<HTMLElement>(FOCUSABLE).forEach((el) => {
    if (el === exclude) return;
    const rect = el.getBoundingClientRect();
    if (isVisible(el, rect)) out.push({ el, rect });
  });
  return out;
}

function score(from: DOMRect, to: DOMRect, dir: Direction): number | null {
  const fromCx = from.left + from.width / 2;
  const fromCy = from.top + from.height / 2;
  const toCx = to.left + to.width / 2;
  const toCy = to.top + to.height / 2;

  let primary: number;
  let secondary: number;
  let overlap: boolean;

  if (dir === "left" || dir === "right") {
    primary = dir === "right" ? to.left - from.right : from.left - to.right;
    if ((dir === "right" ? toCx - fromCx : fromCx - toCx) <= 1) return null;
    overlap = to.top < from.bottom && to.bottom > from.top;
    secondary = overlap ? 0 : Math.abs(toCy - fromCy);
  } else {
    primary = dir === "down" ? to.top - from.bottom : from.top - to.bottom;
    if ((dir === "down" ? toCy - fromCy : fromCy - toCy) <= 1) return null;
    overlap = to.left < from.right && to.right > from.left;
    secondary = overlap ? Math.abs(toCx - fromCx) * 0.2 : Math.abs(toCx - fromCx);
  }

  // Elements overlapping the current one along the primary axis get a
  // negative gap; clamp so they are still reachable but not preferred.
  const gap = Math.max(0, primary);
  // Strongly prefer staying in the same row/column.
  return gap + secondary * (overlap ? 1 : 3);
}

function scrollParentX(el: HTMLElement): HTMLElement | null {
  let node = el.parentElement;
  while (node && node !== document.body) {
    const ox = getComputedStyle(node).overflowX;
    if ((ox === "auto" || ox === "scroll") && node.scrollWidth > node.clientWidth) {
      return node;
    }
    node = node.parentElement;
  }
  return null;
}

function scrollParentY(el: HTMLElement): HTMLElement | null {
  let node = el.parentElement;
  while (node && node !== document.body) {
    const oy = getComputedStyle(node).overflowY;
    if ((oy === "auto" || oy === "scroll") && node.scrollHeight > node.clientHeight) {
      return node;
    }
    node = node.parentElement;
  }
  return null;
}

export function bringIntoView(el: HTMLElement) {
  const rect = el.getBoundingClientRect();

  // Inner vertical scrollers (episode playlist, popovers).
  const sy = scrollParentY(el);
  if (sy) {
    const pr = sy.getBoundingClientRect();
    if (rect.top < pr.top) sy.scrollTop -= pr.top - rect.top + 8;
    else if (rect.bottom > pr.bottom) sy.scrollTop += rect.bottom - pr.bottom + 8;
  }

  // Native horizontal scrollers. (Embla carousels follow focus on their own.)
  const sx = scrollParentX(el);
  if (sx) {
    const pr = sx.getBoundingClientRect();
    if (rect.left < pr.left) sx.scrollLeft -= pr.left - rect.left + EDGE_MARGIN;
    else if (rect.right > pr.right) sx.scrollLeft += rect.right - pr.right + EDGE_MARGIN;
  }

  // Page.
  const r = el.getBoundingClientRect();
  const vh = window.innerHeight;
  if (r.top < TOP_SAFE_AREA) {
    window.scrollBy({ top: r.top - TOP_SAFE_AREA - EDGE_MARGIN, behavior: "smooth" });
  } else if (r.bottom > vh - EDGE_MARGIN) {
    const delta = Math.min(r.bottom - vh + EDGE_MARGIN * 2, r.top - TOP_SAFE_AREA);
    window.scrollBy({ top: delta, behavior: "smooth" });
  }
}

export function focusElement(el: HTMLElement) {
  el.focus({ preventScroll: true });
  bringIntoView(el);
}

export function focusFirst(scope: ParentNode = getScope()) {
  const candidates = getCandidates(scope, null)
    .filter(({ rect }) => rect.bottom > TOP_SAFE_AREA && rect.top < window.innerHeight)
    // Skip the navbar on first focus so OK lands on content.
    .sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left);
  const preferred =
    candidates.find(({ el }) => !el.closest("nav,header")) ?? candidates[0];
  if (preferred) focusElement(preferred.el);
  return !!preferred;
}

export function moveFocus(dir: Direction): boolean {
  const active = document.activeElement as HTMLElement | null;
  if (!active || active === document.body) return focusFirst();

  const scope = getScope();
  const from = active.getBoundingClientRect();
  let best: HTMLElement | null = null;
  let bestScore = Infinity;
  for (const { el, rect } of getCandidates(scope, active)) {
    if (el.contains(active) || active.contains(el)) continue;
    const s = score(from, rect, dir);
    if (s !== null && s < bestScore) {
      bestScore = s;
      best = el;
    }
  }

  if (best) {
    focusElement(best);
    return true;
  }

  // Nothing further in that direction: reveal more of the page.
  if (dir === "down" || dir === "up") {
    window.scrollBy({
      top: (dir === "down" ? 1 : -1) * window.innerHeight * 0.4,
      behavior: "smooth",
    });
  }
  return false;
}

function isTextEntry(el: Element | null): el is HTMLInputElement | HTMLTextAreaElement {
  if (!el) return false;
  if (el instanceof HTMLTextAreaElement) return true;
  if (!(el instanceof HTMLInputElement)) return false;
  return ["text", "search", "email", "password", "url", "number", "tel", ""].includes(
    el.type,
  );
}

/** Installs the global key handler. Returns an uninstall function. */
export function installSpatialNavigation(): () => void {
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    const dir = KEY_TO_DIR[e.key];
    const active = document.activeElement;

    if (dir) {
      // Let text fields move the caret until it hits an edge.
      if (isTextEntry(active) && (dir === "left" || dir === "right")) {
        const len = active.value.length;
        const pos = active.selectionStart ?? 0;
        if ((dir === "left" && pos > 0) || (dir === "right" && pos < len)) return;
      }
      // Native selects / sliders / the video player handle their own arrows.
      if (active instanceof HTMLSelectElement) return;
      if (active?.closest(".art-video-player, [role=slider], [data-tv-native-keys]")) return;

      e.preventDefault();
      moveFocus(dir);
      return;
    }

    if (e.key === "Enter" && active instanceof HTMLElement) {
      // role=button divs etc. don't activate on Enter by default.
      const tag = active.tagName;
      if (tag !== "A" && tag !== "BUTTON" && tag !== "INPUT" && tag !== "TEXTAREA") {
        e.preventDefault();
        active.click();
      }
    }
  };

  // Keep a focus target after route changes / when focus is lost to <body>.
  const onFocusOut = () => {
    requestAnimationFrame(() => {
      if (!document.activeElement || document.activeElement === document.body) {
        focusFirst();
      }
    });
  };

  window.addEventListener("keydown", onKeyDown);
  document.addEventListener("focusout", onFocusOut);
  return () => {
    window.removeEventListener("keydown", onKeyDown);
    document.removeEventListener("focusout", onFocusOut);
  };
}
