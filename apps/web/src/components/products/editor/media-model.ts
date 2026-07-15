/** Pure list-reorder helper shared by drag + keyboard reordering. */
export function moveItem<T>(list: T[], from: number, to: number): T[] {
  if (from < 0 || from >= list.length) return list;
  const clamped = Math.max(0, Math.min(list.length - 1, to));
  if (clamped === from) return list;
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(clamped, 0, item!);
  return next;
}
