// Only headers touching the visible top edge obscure the start of the list.
// A band further down the column must not hide the rows preceding it.
export function workspaceContentTop(column: Element, top: number): number {
  if (!column.closest(".workspace-mode")) return top;
  for (const header of column.querySelectorAll(".column-anchors-top, .band-heading")) {
    const rect = header.getBoundingClientRect();
    if (rect.top > top + 0.5) break;
    top = Math.max(top, rect.bottom);
  }
  return top;
}
