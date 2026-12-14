// This hint is visual only. Selection itself is always updated by the caller.
let navigationHint: { repeat: boolean; delta: 1 | -1 } | null = null;

export function noteNavigation(delta: 1 | -1, repeat: boolean): void {
  const hint = { delta, repeat };
  navigationHint = hint;
  // A boundary keypress may not change selection. Do not let it animate a
  // later, unrelated selection.
  setTimeout(() => {
    if (navigationHint === hint) navigationHint = null;
  }, 0);
}

export function takeNavigationHint() {
  const hint = navigationHint;
  navigationHint = null;
  return hint;
}

export function shouldAnimateSelection(input: {
  previousIndex: number;
  nextIndex: number;
  sameThreads: boolean;
  sameGeometry: boolean;
  scrollNeeded: boolean;
  hint: { repeat: boolean; delta: 1 | -1 } | null;
}): boolean {
  return Boolean(
    input.hint && !input.hint.repeat && input.sameThreads && input.sameGeometry &&
    !input.scrollNeeded && input.previousIndex >= 0 &&
    input.nextIndex - input.previousIndex === input.hint.delta,
  );
}
