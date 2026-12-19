import type { KeyboardEvent } from "react";

/** Arrow through button-based radio groups using the same activation as a click. */
export function handleRadioGroupKeyDown(event: KeyboardEvent<HTMLElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  const buttons = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="radio"]:enabled'),
  );
  const current = buttons.indexOf(event.target as HTMLButtonElement);
  if (current < 0) return;

  let next: number;
  switch (event.key) {
    case "ArrowRight":
    case "ArrowDown":
      next = (current + 1) % buttons.length;
      break;
    case "ArrowLeft":
    case "ArrowUp":
      next = (current + buttons.length - 1) % buttons.length;
      break;
    case "Home":
      next = 0;
      break;
    case "End":
      next = buttons.length - 1;
      break;
    default:
      return;
  }

  event.preventDefault();
  event.stopPropagation();
  buttons[next].focus();
  buttons[next].click();
}
