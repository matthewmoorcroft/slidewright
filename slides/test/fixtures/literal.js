// A regular-expression source that matches `text` exactly, so a Windows path's backslashes and a
// short name's `~` match themselves instead of acting as escapes.
export function literal(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}
