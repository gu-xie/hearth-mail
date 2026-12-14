import "./triageMotion.css";

function reducedMotion() {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function rowFor(id: string): HTMLElement | undefined {
  return Array.from(document.querySelectorAll<HTMLElement>(".thread-list [data-thread-id]"))
    .find((row) => row.dataset.threadId === id);
}

/** Capture before dispatch: the virtualized row itself disappears immediately. */
export function animateArchive(id: string) {
  const row = rowFor(id);
  const list = row?.closest<HTMLElement>(".thread-list");
  if (!row || !list || reducedMotion()) return;
  const bounds = list.getBoundingClientRect();
  const rect = row.getBoundingClientRect();
  if (rect.bottom <= bounds.top || rect.top >= bounds.bottom) return;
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
  window.setTimeout(cleanup, 300);
  const before = new Map(Array.from(list.querySelectorAll<HTMLElement>("[data-thread-id]"), (el) => [el.dataset.threadId, el.getBoundingClientRect().top]));
  requestAnimationFrame(() => {
    for (const el of list.querySelectorAll<HTMLElement>("[data-thread-id]")) {
      const oldTop = before.get(el.dataset.threadId);
      const delta = oldTop === undefined ? 0 : oldTop - el.getBoundingClientRect().top;
      if (delta) {
        el.style.setProperty("--triage-offset", `${delta}px`);
        el.classList.remove("triage-shift");
        void el.offsetWidth;
        el.classList.add("triage-shift");
        el.addEventListener("animationend", () => {
          el.classList.remove("triage-shift");
          el.style.removeProperty("--triage-offset");
        }, { once: true });
      }
    }
  });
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
  requestAnimationFrame(() => {
    const row = rowFor(id);
    if (!row) return;
    row.classList.remove("triage-return", "triage-shift");
    if (transform && opacity) {
      row.style.setProperty("--return-transform", transform);
      row.style.setProperty("--return-opacity", opacity);
    }
    void row.offsetWidth;
    row.classList.add("triage-return");
    const cleanup = (event: AnimationEvent) => {
      if (event.animationName !== "triage-return") return;
      row.classList.remove("triage-return");
      row.style.removeProperty("--return-transform");
      row.style.removeProperty("--return-opacity");
      row.removeEventListener("animationend", cleanup);
      row.removeEventListener("animationcancel", cleanup);
    };
    row.addEventListener("animationend", cleanup);
    row.addEventListener("animationcancel", cleanup);
  });
}
