/**
 * Geometric spatial navigation for TV remotes (D-pad).
 *
 * Arrow keys move focus to the best focusable element in that direction.
 * Anything natively focusable (links, buttons, inputs) participates, plus
 * elements marked with `data-tv-focusable`. Elements or subtrees marked with
 * `data-tv-skip` are ignored.
 *
 * TV specifics handled here:
 * - Rows first: Left/Right stay on the current row, Up/Down prefer the item
 *   below/above in the same column.
 * - Off-screen items (hidden carousel slides, clipped content) are never
 *   focused, except the neighbours inside the carousel/row being browsed, which
 *   the carousel then scrolls into view.
 * - The focused item is kept away from the screen edges (scrolling instantly
 *   while a key is held, smoothly otherwise).
 * - Text fields don't pop the on-screen keyboard while you move through them:
 *   they are locked until OK is pressed.
 * - Focus is restored to the item you came from when going back, and moved to
 *   the page's content (not the navbar) after navigation.
 *
 * Kept allocation-light: elements are only measured on key press, and style
 * checks run only for the few best candidates.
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

/** Containers whose off-screen items stay reachable with Left/Right. */
const ROW_CONTAINER = "[aria-roledescription=carousel],[data-tv-row]";

const EDGE_MARGIN = 24;
/** Ignore auto-repeat events that arrive faster than this (ms). */
const REPEAT_INTERVAL = 90;
/** Presses closer together than this scroll instantly instead of smoothly. */
const FAST_PRESS_INTERVAL = 250;

let lastMoveAt = 0;
/** Set on any key press; stops automatic focus placement after navigation. */
let userInteracted = false;

type Candidate = { el: HTMLElement; rect: DOMRect };

/** Bottom edge of the fixed navbar: the page's usable area starts below it. */
function topSafeArea(): number {
  const nav = document.querySelector<HTMLElement>("[data-tv-navbar]");
  if (!nav) return 0;
  const r = nav.getBoundingClientRect();
  return r.bottom > 0 ? r.bottom : 0;
}

/** Restrict navigation to an open modal/popover/sheet when there is one. */
function getScope(): ParentNode {
  const dialogs = document.querySelectorAll<HTMLElement>(
    "[role=dialog][data-state=open],[role=alertdialog][data-state=open],[role=menu][data-state=open],[data-radix-popper-content-wrapper]",
  );
  return dialogs.length ? dialogs[dialogs.length - 1] : document;
}

function getCandidates(scope: ParentNode, exclude: Element | null): Candidate[] {
  const out: Candidate[] = [];
  scope.querySelectorAll<HTMLElement>(FOCUSABLE).forEach((el) => {
    // Tab panels are focusable containers (tabindex=0): never a D-pad stop.
    if (el === exclude || el.getAttribute("role") === "tabpanel") return;
    out.push({ el, rect: measure(el) });
  });
  return out.filter(({ rect }) => rect.width >= 2 && rect.height >= 2);
}

/**
 * An element's box. Links wrapping a positioned card (e.g. the fanned-out
 * featured collection posters) have an empty box of their own, so use the
 * card's instead.
 */
function measure(el: HTMLElement): DOMRect {
  const rect = el.getBoundingClientRect();
  if ((rect.width < 2 || rect.height < 2) && el.tagName === "A" && el.firstElementChild) {
    return el.firstElementChild.getBoundingClientRect();
  }
  return rect;
}

/**
 * Full visibility check, run only on the best few candidates.
 * `rowContainer` is the carousel/row the current focus is in: its own
 * off-screen items are allowed so Left/Right can scroll through it.
 */
function isUsable(el: HTMLElement, rect: DOMRect, rowContainer: Element | null): boolean {
  if (el.closest("[data-tv-skip],[inert],[aria-hidden=true]")) return false;
  const offscreenX = rect.right <= 1 || rect.left >= window.innerWidth - 1;
  if (offscreenX && !(rowContainer && rowContainer.contains(el))) return false;
  const style = getComputedStyle(el);
  if (style.visibility === "hidden" || style.display === "none" || style.opacity === "0") {
    return false;
  }
  // Hidden by an ancestor (display:none parents give zero rects, but
  // visibility/opacity on a parent does not).
  if (typeof el.checkVisibility === "function") {
    return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  }
  return true;
}

function score(from: DOMRect, to: DOMRect, dir: Direction): number | null {
  const fromCx = from.left + from.width / 2;
  const fromCy = from.top + from.height / 2;
  const toCx = to.left + to.width / 2;
  const toCy = to.top + to.height / 2;

  if (dir === "left" || dir === "right") {
    if ((dir === "right" ? toCx - fromCx : fromCx - toCx) <= 1) return null;
    const gap = Math.max(0, dir === "right" ? to.left - from.right : from.left - to.right);
    const overlap = to.top < from.bottom - 1 && to.bottom > from.top + 1;
    if (overlap) return gap + Math.abs(toCy - fromCy) * 0.5;
    // Not on this row: only as a fallback for slightly misaligned layouts.
    // At the end of a row, Left/Right stays put instead of wrapping.
    const dy = to.top >= from.bottom ? to.top - from.bottom : from.top - to.bottom;
    if (dy > 48) return null;
    return 100_000 + gap + dy * 4;
  }

  if ((dir === "down" ? toCy - fromCy : fromCy - toCy) <= 1) return null;
  const gap = Math.max(0, dir === "down" ? to.top - from.bottom : from.top - to.bottom);
  const overlap = to.left < from.right - 1 && to.right > from.left + 1;
  if (overlap) return gap + Math.abs(toCx - fromCx) * 0.3;
  const dx = to.left >= from.right ? to.left - from.right : from.left - to.right;
  return gap + 150 + dx * 2;
}

function scrollParent(el: HTMLElement, axis: "x" | "y"): HTMLElement | null {
  let node = el.parentElement;
  while (node && node !== document.body && node !== document.documentElement) {
    const style = getComputedStyle(node);
    const o = axis === "x" ? style.overflowX : style.overflowY;
    const scrollable =
      axis === "x" ? node.scrollWidth > node.clientWidth : node.scrollHeight > node.clientHeight;
    if ((o === "auto" || o === "scroll") && scrollable) return node;
    node = node.parentElement;
  }
  return null;
}

export function bringIntoView(el: HTMLElement, instant = false) {
  const behavior: ScrollBehavior = instant ? "auto" : "smooth";
  const rect = measure(el);

  // Inner vertical scrollers (episode lists, popovers).
  const sy = scrollParent(el, "y");
  if (sy) {
    const pr = sy.getBoundingClientRect();
    if (rect.top < pr.top) sy.scrollTop -= pr.top - rect.top + 8;
    else if (rect.bottom > pr.bottom) sy.scrollTop += rect.bottom - pr.bottom + 8;
  }

  // Native horizontal scrollers. (Carousels follow focus on their own.)
  const sx = scrollParent(el, "x");
  if (sx) {
    const pr = sx.getBoundingClientRect();
    if (rect.left < pr.left) sx.scrollLeft -= pr.left - rect.left + EDGE_MARGIN;
    else if (rect.right > pr.right) sx.scrollLeft += rect.right - pr.right + EDGE_MARGIN;
  }

  // Page: keep the focused item comfortably inside the area below the navbar,
  // centring it when it has to move so the next row peeks in.
  if (el.closest("[data-tv-navbar]")) return;
  const r = measure(el);
  const top = topSafeArea() + EDGE_MARGIN;
  const bottom = window.innerHeight - EDGE_MARGIN;
  if (r.top >= top && r.bottom <= bottom) return;
  const usable = bottom - top;
  const delta =
    r.height >= usable ? r.top - top : r.top + r.height / 2 - (top + usable / 2);
  window.scrollBy({ top: delta, behavior });
}

// ---------------------------------------------------------------------------
// Text fields: no on-screen keyboard until OK is pressed.
// ---------------------------------------------------------------------------

function isTextEntry(el: Element | null): el is HTMLInputElement | HTMLTextAreaElement {
  if (!el) return false;
  if (el instanceof HTMLTextAreaElement) return true;
  if (!(el instanceof HTMLInputElement)) return false;
  return ["text", "search", "email", "password", "url", "number", "tel", ""].includes(
    el.type,
  );
}

function lockTextEntry(el: HTMLInputElement | HTMLTextAreaElement) {
  if (el.readOnly && !el.dataset.tvLocked) return; // genuinely read-only field
  el.readOnly = true;
  el.dataset.tvLocked = "1";
}

function unlockTextEntry(el: HTMLInputElement | HTMLTextAreaElement) {
  if (!el.dataset.tvLocked) return;
  el.readOnly = false;
  delete el.dataset.tvLocked;
  // Re-focus so the WebView opens the on-screen keyboard.
  el.blur();
  el.focus({ preventScroll: true });
  el.click();
  const end = el.value.length;
  try {
    el.setSelectionRange(end, end);
  } catch {
    // some input types don't support selection
  }
}

const isLocked = (el: Element | null) =>
  isTextEntry(el) && el.dataset.tvLocked === "1";

// ---------------------------------------------------------------------------
// Focus movement
// ---------------------------------------------------------------------------

export function focusElement(el: HTMLElement, instant = false) {
  if (isTextEntry(el)) lockTextEntry(el);
  el.focus({ preventScroll: true });
  bringIntoView(el, instant);
}

/** Focuses the first content item on screen (skipping the navbar if possible). */
export function focusFirst(scope: ParentNode = getScope(), instant = true): boolean {
  const top = scope === document ? topSafeArea() : 0;
  const candidates = getCandidates(scope, null)
    .filter(({ rect }) => rect.bottom > top && rect.top < window.innerHeight)
    .sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left);
  const usable = candidates.filter(({ el, rect }) => isUsable(el, rect, null));
  const preferred =
    usable.find(({ el }) => !el.closest("[data-tv-navbar],nav,header")) ?? usable[0];
  if (preferred) focusElement(preferred.el, instant);
  return !!preferred;
}

export function moveFocus(dir: Direction, instant = false): boolean {
  const active = document.activeElement as HTMLElement | null;
  const scope = getScope();
  if (
    !active ||
    active === document.body ||
    (scope !== document && !(scope as Element).contains(active))
  ) {
    return focusFirst(scope, instant);
  }

  const from = measure(active);
  const rowContainer = active.closest(ROW_CONTAINER);
  const activeInNav = !!active.closest("[data-tv-navbar]");
  const scored: { el: HTMLElement; rect: DOMRect; s: number }[] = [];
  for (const { el, rect } of getCandidates(scope, active)) {
    if (el.contains(active) || active.contains(el)) continue;
    let target = rect;
    if (!activeInNav && el.closest("[data-tv-navbar]")) {
      // The fixed navbar is reached with Up only, and only once there is
      // nothing above in the page: score it as if it sat at the page top.
      if (dir !== "up") continue;
      target = new DOMRect(rect.x, rect.y - window.scrollY, rect.width, rect.height);
    }
    const s = score(from, target, dir);
    if (s !== null) scored.push({ el, rect, s });
  }
  scored.sort((a, b) => a.s - b.s);

  for (const { el, rect } of scored) {
    if (isUsable(el, rect, rowContainer)) {
      focusElement(el, instant);
      return true;
    }
  }

  // Nothing further in that direction: reveal more of the page (e.g. text
  // below the last focusable item), unless we're inside a dialog.
  if ((dir === "down" || dir === "up") && scope === document) {
    window.scrollBy({
      top: (dir === "down" ? 1 : -1) * window.innerHeight * 0.4,
      behavior: instant ? "auto" : "smooth",
    });
  }
  return false;
}

// ---------------------------------------------------------------------------
// Back button
// ---------------------------------------------------------------------------

/**
 * Handles the remote's Back button before the app navigates back.
 * Returns true when it was used up here: closing a dialog/menu, or leaving a
 * text field that is being typed into.
 */
export function handleTvBack(): boolean {
  const active = document.activeElement as HTMLElement | null;

  if (getScope() !== document) {
    const target = active && active !== document.body ? active : document.body;
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }),
    );
    return true;
  }

  if (isTextEntry(active) && !isLocked(active)) {
    lockTextEntry(active);
    return true;
  }

  return false;
}

// ---------------------------------------------------------------------------
// Focus restore across navigation
// ---------------------------------------------------------------------------

const RESTORE_KEY = "kitsune_tv_focus";

type SavedFocus = { href: string; nth: number };

function pageKey() {
  return location.pathname + location.search;
}

function readSaved(): Record<string, SavedFocus> {
  try {
    return JSON.parse(sessionStorage.getItem(RESTORE_KEY) || "{}");
  } catch {
    return {};
  }
}

function rememberFocus(el: Element) {
  const link = el.closest("a[href]");
  if (!link || link.closest("[data-tv-navbar]")) return;
  const href = link.getAttribute("href") || "";
  const same = document.querySelectorAll(`a[href="${CSS.escape(href)}"]`);
  const nth = Math.max(0, Array.prototype.indexOf.call(same, link));
  const saved = readSaved();
  saved[pageKey()] = { href, nth };
  // Bounded: keep the 30 most recent pages.
  const keys = Object.keys(saved);
  for (const k of keys.slice(0, Math.max(0, keys.length - 30))) delete saved[k];
  try {
    sessionStorage.setItem(RESTORE_KEY, JSON.stringify(saved));
  } catch {
    // storage full or disabled: restoring focus is best-effort
  }
}

function restoreSavedFocus(): boolean {
  const saved = readSaved()[pageKey()];
  if (!saved) return false;
  const links = document.querySelectorAll<HTMLElement>(`a[href="${CSS.escape(saved.href)}"]`);
  const el = links[saved.nth] ?? links[0];
  if (!el) return false;
  const rect = measure(el);
  if (rect.width < 2 || rect.height < 2) return false;
  focusElement(el, true);
  return true;
}

/**
 * Places focus after a page load or route change: back on the item you left
 * this page from, otherwise on the first content item. Content often arrives a
 * moment later, so it keeps trying for a few seconds until the user presses a
 * key. Returns a cancel function.
 */
export function placeFocusAfterNavigation(): () => void {
  userInteracted = false;
  let tries = 0;
  let timer: number | undefined;

  const attempt = () => {
    if (userInteracted) return;
    tries++;
    const lastTry = tries >= 30;

    // 1. Back on the item this page was left from.
    if (restoreSavedFocus()) return;
    const waitingForSaved = !!readSaved()[pageKey()];

    // 2. The page's main action (Play, Start Watching...), once it's usable.
    const main = document.querySelector<HTMLElement>("[data-tv-autofocus]");
    if (main) {
      const usable =
        !main.hasAttribute("disabled") &&
        isUsable(main, measure(main), null) &&
        measure(main).width >= 2;
      if (usable) {
        if (document.activeElement !== main) focusElement(main, true);
        if (!waitingForSaved) return;
      }
    }

    // 3. Otherwise the first content item.
    const active = document.activeElement as HTMLElement | null;
    const onContent =
      !!active &&
      active !== document.body &&
      document.body.contains(active) &&
      !active.closest("[data-tv-navbar]");
    if (!onContent && (!main || lastTry)) focusFirst(getScope(), true);

    // Keep trying while the page is still filling in (up to ~6s): content,
    // the main action or a saved card often arrive a moment later.
    const settled = onContent && !main && !waitingForSaved;
    if (!settled && !lastTry) timer = window.setTimeout(attempt, 200);
  };

  timer = window.setTimeout(attempt, 120);
  return () => window.clearTimeout(timer);
}

// ---------------------------------------------------------------------------
// Key handling
// ---------------------------------------------------------------------------

/** Installs the global key handler. Returns an uninstall function. */
export function installSpatialNavigation(): () => void {
  const onKeyDown = (e: KeyboardEvent) => {
    userInteracted = true;
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    const dir = KEY_TO_DIR[e.key];
    const active = document.activeElement as HTMLElement | null;

    if (dir) {
      // Text field being typed into: arrows move the caret until an edge.
      if (isTextEntry(active) && !isLocked(active) && (dir === "left" || dir === "right")) {
        const len = active.value.length;
        const pos = active.selectionStart ?? 0;
        if ((dir === "left" && pos > 0) || (dir === "right" && pos < len)) return;
      }
      // Native selects / sliders / the video player handle their own arrows.
      if (active instanceof HTMLSelectElement) return;
      if (active?.closest(".art-video-player, [role=slider], [data-tv-native-keys]")) return;

      e.preventDefault();
      const now = performance.now();
      if (e.repeat && now - lastMoveAt < REPEAT_INTERVAL) return;
      const instant = e.repeat || now - lastMoveAt < FAST_PRESS_INTERVAL;
      lastMoveAt = now;
      moveFocus(dir, instant);
      return;
    }

    if (e.key === "Enter" && active instanceof HTMLElement) {
      if (isLocked(active)) {
        e.preventDefault();
        unlockTextEntry(active as HTMLInputElement);
        return;
      }
      // role=button divs etc. don't activate on Enter by default.
      const tag = active.tagName;
      if (tag !== "A" && tag !== "BUTTON" && tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") {
        e.preventDefault();
        active.click();
      }
    }
  };

  // Only focus the user moved is remembered: automatic placement after a
  // navigation must not overwrite the item to come back to.
  const onFocusIn = (e: FocusEvent) => {
    if (userInteracted && e.target instanceof Element) rememberFocus(e.target);
  };

  // Keep a focus target when focus is lost to <body> (removed elements,
  // closed dialogs).
  const onFocusOut = () => {
    requestAnimationFrame(() => {
      if (!document.activeElement || document.activeElement === document.body) {
        focusFirst();
      }
    });
  };

  // Arrow keys belong to spatial navigation, not to components' own key
  // handling: dropdown triggers open on Up/Down (moving past a filter
  // re-opened it every time) and button groups such as the genre filter move
  // through their items on every arrow, so the D-pad could never leave them.
  // This runs in the capture phase, before those handlers. Open lists and
  // menus keep their own arrow handling.
  const onKeyDownCapture = (e: KeyboardEvent) => {
    if (!KEY_TO_DIR[e.key] || e.altKey || e.ctrlKey || e.metaKey) return;
    const active = document.activeElement as HTMLElement | null;
    if (!active || active === document.body) return;
    if (active.closest("[role=listbox],[role=menu],[role=slider],.art-video-player,[data-tv-native-keys]")) {
      return;
    }
    if (active instanceof HTMLSelectElement) return;
    e.stopPropagation();
    onKeyDown(e);
  };

  window.addEventListener("keydown", onKeyDownCapture, true);
  window.addEventListener("keydown", onKeyDown);
  document.addEventListener("focusin", onFocusIn);
  document.addEventListener("focusout", onFocusOut);
  return () => {
    window.removeEventListener("keydown", onKeyDownCapture, true);
    window.removeEventListener("keydown", onKeyDown);
    document.removeEventListener("focusin", onFocusIn);
    document.removeEventListener("focusout", onFocusOut);
  };
}
