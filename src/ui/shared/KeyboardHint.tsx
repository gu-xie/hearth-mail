export function KeyboardHint({
  children,
  subtle = false,
  className,
}: {
  children: string;
  subtle?: boolean;
  className?: string;
}) {
  const classes = [
    "kbd",
    subtle ? "kbd-subtle" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");
  return <kbd className={classes}>{children}</kbd>;
}
