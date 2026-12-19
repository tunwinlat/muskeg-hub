/**
 * The item to focus next in a vertical list with arrow-key navigation, or null when the key isn't
 * one the list handles. ArrowDown/ArrowUp wrap around; Home/End jump to the ends. `index` is the
 * focused item's position, or -1 when focus is not on an item (ArrowDown then lands on the first,
 * ArrowUp on the last).
 */
export function nextRovingIndex(key: string, index: number, count: number): number | null {
  if (count <= 0) return null
  switch (key) {
    case 'ArrowDown': return index < 0 || index >= count - 1 ? 0 : index + 1
    case 'ArrowUp': return index <= 0 ? count - 1 : index - 1
    case 'Home': return 0
    case 'End': return count - 1
    default: return null
  }
}
