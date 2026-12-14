export function KeyboardHint({
  children,
  subtle = false,
}: {
  children: string;
  subtle?: boolean;
}) {
  return <kbd className={subtle ? "kbd kbd-subtle" : "kbd"}>{children}</kbd>;
}
