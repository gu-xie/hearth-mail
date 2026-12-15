import "./triageMotion.css";

function reducedMotion() {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function rowFor(id: string): HTMLElement | undefined {
  return Array.from(document.querySelectorAll<HTMLElement>(".thread-list [data-thread-id]"))
    .find((row) => row.dataset.threadId === id);
}

let pendingFlipList: HTMLElement | null = null;
let pendingFlipBefore: Map<string | undefined, number> | null = null;
let pendingFlipFrame: number | null = null;
let pendingUndoFrame: number | null = null;

export function clearTriageMotion(list?: HTMLElement | null) {
  if (pendingFlipFrame !== null) {
    cancelAnimationFrame(pendingFlipFrame);
    pendingFlipFrame = null;
  }
  if (pendingUndoFrame !== null) {
    cancelAnimationFrame(pendingUndoFrame);
    pendingUndoFrame = null;
  }
  pendingFlipList = null;
  pendingFlipBefore = null;
  const target =
    list === undefined ? (typeof document !== "undefined" ? document : null) : list;
  if (target) {
    for (const el of target.querySelectorAll<HTMLElement>("[data-thread-id]")) {
      el.classList.remove("triage-shift", "triage-return");
      el.style.removeProperty("--triage-offset");
      el.style.removeProperty("--return-transform");
      el.style.removeProperty("--return-opacity");
    }
  }
  if (typeof document !== "undefined") {
    for (const clip of document.body.querySelectorAll(".triage-ghost-clip")) {
      clip.remove();
    }
  }
}

function scheduleRowShift(list: HTMLElement) {
  if (!pendingFlipBefore || pendingFlipList !== list) {
    pendingFlipList = list;
    pendingFlipBefore = new Map(
      Array.from(list.querySelectorAll<HTMLElement>("[data-thread-id]"), (el) => [
        el.dataset.threadId,
        el.getBoundingClientRect().top,
      ]),
    );
  }
  if (pendingFlipFrame !== null) return;
  pendingFlipFrame = requestAnimationFrame(() => {
    const targetList = pendingFlipList;
    const before = pendingFlipBefore;
    pendingFlipList = null;
    pendingFlipBefore = null;
    pendingFlipFrame = null;
    if (!targetList || !before) return;
    for (const el of targetList.querySelectorAll<HTMLElement>("[data-thread-id]")) {
      const oldTop = before.get(el.dataset.threadId);
      const delta = oldTop === undefined ? 0 : oldTop - el.getBoundingClientRect().top;
      if (delta) {
        el.style.setProperty("--triage-offset", `${delta}px`);
        el.classList.remove("triage-shift");
        void el.offsetWidth;
        el.classList.add("triage-shift");
        let done = false;
        const finish = (event?: AnimationEvent) => {
          if (done) return;
          if (event && event.animationName !== "triage-shift") return;
          done = true;
          el.classList.remove("triage-shift");
          el.style.removeProperty("--triage-offset");
          el.removeEventListener("animationend", finish);
          el.removeEventListener("animationcancel", finish);
        };
        el.addEventListener("animationend", finish);
        el.addEventListener("animationcancel", finish);
        window.setTimeout(() => finish(), 260);
      }
    }
  });
}

/** Capture before dispatch: the virtualized row itself disappears immediately. */
export function animateArchive(id: string) {
  const row = rowFor(id);
  const list = row?.closest<HTMLElement>(".thread-list");
  if (!row || !list || reducedMotion()) return;
  const bounds = list.getBoundingClientRect();
  const rect = row.getBoundingClientRect();
  if (rect.bottom <= bounds.top || rect.top >= bounds.bottom) return;
  scheduleRowShift(list);
  const clip = document.createElement("div");
  clip.className = "triage-ghost-clip";
  clip.dataset.archiveId = id;
  clip.setAttribute("aria-hidden", "true");
  clip.setAttribute("inert", "");
  Object.assign(clip.style, { left: `${bounds.left}px`, top: `${bounds.top}px`, width: `${bounds.width}px`, height: `${bounds.height}px` });
  const ghost = row.cloneNode(true) as HTMLElement;
  ghost.removeAttribute("data-thread-id");
  ghost.classList.remove("triage-return", "triage-shift", "mail-arrival");
  ghost.classList.add("triage-ghost");
  Object.assign(ghost.style, { position: "absolute", left: `${rect.left - bounds.left}px`, top: `${rect.top - bounds.top}px`, width: `${rect.width}px`, height: `${rect.height}px` });
  clip.appendChild(ghost);
  document.body.appendChild(clip);
  const cleanup = () => clip.remove();
  ghost.addEventListener("animationend", cleanup, { once: true });
  ghost.addEventListener("animationcancel", cleanup, { once: true });
  window.setTimeout(cleanup, 300);
}

export function animateUndo(id: string) {
  const clip = Array.from(document.querySelectorAll<HTMLElement>(".triage-ghost-clip"))
    .find((el) => el.dataset.archiveId === id);
  const ghost = clip?.firstElementChild;
  const style = ghost && getComputedStyle(ghost);
  const transform = style?.transform;
  const opacity = style?.opacity;
  clip?.remove();
  if (reducedMotion()) return;
  if (pendingUndoFrame !== null) {
    cancelAnimationFrame(pendingUndoFrame);
    pendingUndoFrame = null;
  }
  pendingUndoFrame = requestAnimationFrame(() => {
    pendingUndoFrame = null;
    const row = rowFor(id);
    if (!row) return;
    row.classList.remove("triage-return", "triage-shift");
    if (transform && opacity) {
      row.style.setProperty("--return-transform", transform);
      row.style.setProperty("--return-opacity", opacity);
    }
    void row.offsetWidth;
    row.classList.add("triage-return");
    let done = false;
    const cleanup = (event?: AnimationEvent) => {
      if (done) return;
      if (event && event.animationName !== "triage-return") return;
      done = true;
      row.classList.remove("triage-return");
      row.style.removeProperty("--return-transform");
      row.style.removeProperty("--return-opacity");
      row.removeEventListener("animationend", cleanup);
      row.removeEventListener("animationcancel", cleanup);
    };
    row.addEventListener("animationend", cleanup);
    row.addEventListener("animationcancel", cleanup);
    window.setTimeout(() => cleanup(), 260);
  });
}
