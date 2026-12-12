// Injected before artifact scripts. Keep the port and its bound sender private to this closure.
document.currentScript.remove();
const { port1, port2 } = new MessageChannel();
const send = MessagePort.prototype.postMessage.bind(port1);
const readData = Function.prototype.call.bind(
  Object.getOwnPropertyDescriptor(MessageEvent.prototype, "data").get,
);
const defer = window.setTimeout.bind(window);
const cancelTimer = window.clearTimeout.bind(window);
const preventDefault = Function.prototype.call.bind(Event.prototype.preventDefault);
const stopImmediate = Function.prototype.call.bind(Event.prototype.stopImmediatePropagation);
const stop = Function.prototype.call.bind(Event.prototype.stopPropagation);
const closest = Function.prototype.call.bind(Element.prototype.closest);
const query = document.querySelector.bind(document);
const queryAll = document.querySelectorAll.bind(document);
window.parent.postMessage(handshake, "*", [port2]);

const overlay = document.createElement("div");
overlay.dataset.t3CommentOverlay = "";
overlay.style.cssText =
  "all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;overflow:hidden";
const root = overlay.attachShadow({ mode: "open" });
const ring = document.createElement("div");
ring.style.cssText =
  "position:absolute;display:none;outline:2px solid #6366f1;background:#6366f114;border-radius:3px;pointer-events:none";
const hint = document.createElement("span");
hint.style.cssText =
  "position:absolute;left:0;background:#4338ca;color:white;font:12px/18px system-ui;padding:0 5px;border-radius:3px;white-space:nowrap";
ring.append(hint);
root.append(ring);
let mode = "interact";
let pins = [];
let focused = null;
let highlight = null;
let timeout;
let scheduled = false;
let lastMissing = null;

function targetOf(event) {
  const el = event.target;
  if (
    !(el instanceof Element) ||
    closest(el, "[data-t3-comment-overlay]") ||
    el === document.documentElement ||
    el === document.body
  )
    return null;
  return closest(el, "button,a,label,select,[role=button],[role=tab]") || closest(el, "svg") || el;
}

function selectorFor(el) {
  const path = [];
  for (let node = el; node; node = node.parentElement) {
    for (const attr of ["id", "data-testid", "data-scene", "aria-label"]) {
      const value = node.getAttribute(attr);
      if (!value || value.length > 180) continue;
      const key =
        attr === "id" ? "#" + CSS.escape(value) : "[" + attr + '="' + CSS.escape(value) + '"]';
      const selector = [key, ...path].join(" > ");
      if (selector.length <= 512 && queryAll(key).length === 1) return selector;
    }
    let index = 1;
    for (
      let sibling = node.previousElementSibling;
      sibling;
      sibling = sibling.previousElementSibling
    ) {
      if (sibling.localName === node.localName) index++;
    }
    const tag = CSS.escape(node.localName);
    let unique = index === 1;
    for (
      let sibling = node.nextElementSibling;
      unique && sibling;
      sibling = sibling.nextElementSibling
    ) {
      if (sibling.localName === node.localName) unique = false;
    }
    path.unshift(unique ? tag : tag + ":nth-of-type(" + index + ")");
    if (path.join(" > ").length > 512) return "";
  }
  return path.join(" > ");
}

function quoteFor(el) {
  const text = (
    el.getAttribute("aria-label") ||
    el.getAttribute("alt") ||
    el.innerText ||
    el.textContent ||
    ""
  )
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 180);
  return (el.localName + (text ? " “" + text + "”" : "")).slice(0, 240);
}

function match(selector, quote) {
  try {
    const el = query(selector);
    // An identifier on an ancestor still leaves a positional path to the target.
    const positional =
      selector.includes(" > ") || !(selector.startsWith("#") || selector.startsWith("["));
    if (
      el &&
      el.getClientRects().length &&
      (el.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) ??
        getComputedStyle(el).visibility === "visible") &&
      (!positional || quoteFor(el) === quote)
    )
      return el;
  } catch {
    // A selector from an older artifact can be invalid in this engine.
  }
  return null;
}

function draw() {
  scheduled = false;
  if (!overlay.isConnected && (pins.length || highlight)) document.documentElement.append(overlay);
  if (highlight?.isConnected) {
    const rect = highlight.getBoundingClientRect();
    Object.assign(ring.style, {
      display: "block",
      left: rect.left + "px",
      top: rect.top + "px",
      width: rect.width + "px",
      height: rect.height + "px",
    });
    hint.textContent = highlight.localName;
    hint.style.top = rect.top > 22 ? "-21px" : "1px";
  } else ring.style.display = "none";

  const missing = [];
  const positions = new Map();
  const targets = pins.map(({ selector, quote }) => {
    const el = match(selector, quote);
    return { el, rect: el?.getBoundingClientRect() };
  });
  for (const [index, { id, button }] of pins.entries()) {
    const { el, rect } = targets[index];
    if (!el) missing.push(id);
    if (!button) continue;
    button.hidden =
      !rect ||
      rect.bottom <= 0 ||
      rect.top >= innerHeight ||
      rect.right <= 0 ||
      rect.left >= innerWidth;
    if (button.hidden) continue;
    const count = positions.get(el) || 0;
    positions.set(el, count + 1);
    button.style.left = Math.min(innerWidth - 22, Math.max(0, rect.right - 10 - count * 23)) + "px";
    button.style.top = Math.max(0, rect.top - 10) + "px";
    button.style.background = id === focused ? "#4338ca" : "#334155";
  }
  const key = JSON.stringify(missing);
  if (key !== lastMissing) {
    lastMissing = key;
    send({ type: "missing", ids: missing });
  }
}

function schedule() {
  if (!scheduled && (pins.length || highlight)) {
    scheduled = true;
    requestAnimationFrame(draw);
  }
}

const observer = new MutationObserver(schedule);
window.addEventListener("scroll", schedule, true);
window.addEventListener("resize", schedule);
window.addEventListener("load", schedule, true);
window.addEventListener("transitionend", schedule, true);
window.addEventListener(
  "pointermove",
  (event) => {
    if (mode !== "commenting" || !event.isTrusted) return;
    const el = targetOf(event);
    if (highlight === el) return;
    highlight = el;
    if (el) schedule();
    else ring.style.display = "none";
  },
  true,
);
window.addEventListener(
  "pointerout",
  (event) => {
    if (mode === "commenting" && !event.relatedTarget) {
      highlight = null;
      ring.style.display = "none";
    }
  },
  true,
);

// Some prototypes switch scenes on press, before the click is dispatched.
for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
  window.addEventListener(
    type,
    (event) => {
      if (mode !== "commenting" || event.target === overlay) return;
      stopImmediate(event);
      if (type === "mousedown") preventDefault(event);
    },
    true,
  );
}

window.addEventListener(
  "click",
  (event) => {
    if (mode !== "commenting" || event.target === overlay) return;
    preventDefault(event);
    stopImmediate(event);
    if (!event.isTrusted) return;
    const el = targetOf(event);
    if (!el) return;
    const selector = selectorFor(el);
    if (!selector || selector.length > 512) return;
    const quote = quoteFor(el);
    send({ type: "pick", selector, quote });
  },
  true,
);
window.addEventListener(
  "keydown",
  (event) => {
    if (mode === "interact" || event.key !== "Escape" || !event.isTrusted) return;
    preventDefault(event);
    stopImmediate(event);
    send({ type: "cancel" });
  },
  true,
);

// Until dispatch returns, even a DOM hook can see the private port via window.event.
port1.onmessage = (event) => {
  const data = readData(event);
  if (data.type === "focus") defer(focusPin, 0, data.selector, data.quote);
  else defer(syncPins, 0, data.mode, data.focused, data.pins);
};

function focusPin(selector, quote) {
  const el = match(selector, quote);
  if (!el) return;
  el.scrollIntoView({
    block: "center",
    inline: "nearest",
    behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
  });
  highlight = el;
  cancelTimer(timeout);
  timeout = defer(() => {
    highlight = null;
    draw();
  }, 1300);
  draw();
}

function syncPins(nextMode, nextFocused, nextPins) {
  if (mode !== nextMode) {
    cancelTimer(timeout);
    highlight = null;
    mode = nextMode;
  }
  focused = nextFocused;
  for (const pin of pins) pin.button?.remove();
  pins = nextPins.map(({ id, selector, quote, number }) => {
    if (number === null) return { id, selector, quote };
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = String(number);
    button.style.cssText =
      "position:absolute;pointer-events:auto;cursor:pointer;color:white;border:1.5px solid white;border-radius:50%;min-width:21px;height:21px;padding:0 3px;box-shadow:0 1px 4px #0004;font:600 11px system-ui";
    button.addEventListener("click", (event) => {
      stop(event);
      if (event.isTrusted) send({ type: "select", id });
    });
    root.append(button);
    return { id, selector, quote, button };
  });
  observer.disconnect();
  if (pins.length)
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
  draw();
}
