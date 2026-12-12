// Injected before artifact scripts. Keep the port and its bound sender private to this closure.
document.currentScript.remove();
const { port1, port2 } = new MessageChannel();
const send = port1.postMessage.bind(port1);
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
    el.closest("[data-t3-comment-overlay]") ||
    el === document.documentElement ||
    el === document.body
  )
    return null;
  return el.closest("button,a,label,select,[role=button],[role=tab]") || el.closest("svg") || el;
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
      if (selector.length <= 512 && document.querySelectorAll(key).length === 1) return selector;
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

function match(selector) {
  try {
    const el = document.querySelector(selector);
    if (
      el &&
      el.getClientRects().length &&
      (el.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) ??
        getComputedStyle(el).visibility === "visible")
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
  const targets = pins.map(({ selector }) => {
    const el = match(selector);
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
      event.stopImmediatePropagation();
      if (type === "mousedown") event.preventDefault();
    },
    true,
  );
}

window.addEventListener(
  "click",
  (event) => {
    if (mode !== "commenting" || event.target === overlay) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!event.isTrusted) return;
    const el = targetOf(event);
    if (!el) return;
    const selector = selectorFor(el);
    if (!selector || selector.length > 512) return;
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
    const quote = (el.localName + (text ? " “" + text + "”" : "")).slice(0, 240);
    send({ type: "pick", selector, quote });
  },
  true,
);
window.addEventListener(
  "keydown",
  (event) => {
    if (mode === "interact" || event.key !== "Escape" || !event.isTrusted) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    send({ type: "cancel" });
  },
  true,
);

port1.onmessage = ({ data }) => {
  if (data.type === "focus") {
    const el = match(data.selector);
    if (!el) return;
    el.scrollIntoView({
      block: "center",
      inline: "nearest",
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
    });
    highlight = el;
    clearTimeout(timeout);
    timeout = setTimeout(() => {
      highlight = null;
      draw();
    }, 1300);
  } else {
    if (mode !== data.mode) {
      clearTimeout(timeout);
      highlight = null;
      mode = data.mode;
    }
    focused = data.focused;
    for (const pin of pins) pin.button?.remove();
    pins = data.pins.map(({ id, selector, number }) => {
      if (number === null) return { id, selector };
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = String(number);
      button.style.cssText =
        "position:absolute;pointer-events:auto;cursor:pointer;color:white;border:1.5px solid white;border-radius:50%;min-width:21px;height:21px;padding:0 3px;box-shadow:0 1px 4px #0004;font:600 11px system-ui";
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        if (event.isTrusted) send({ type: "select", id });
      });
      root.append(button);
      return { id, selector, button };
    });
    observer.disconnect();
    if (pins.length)
      observer.observe(document.documentElement, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
  }
  draw();
};
