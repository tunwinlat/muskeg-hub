type MapRow = { id: string; workspaceId: string; projectId?: string | null }

export function mapRefreshIsCurrent(mounted: boolean, workspaceBefore: number, workspaceNow: number, reconnectBefore: number, reconnectNow: number): boolean {
  return mounted && workspaceBefore === workspaceNow && reconnectBefore === reconnectNow
}

/** Select only unchanged rows related to this project at either end of the request. */
export function selectProjectMapRows<T extends MapRow, M extends MapRow>(
  rows: T[], workspaceId: string, projectId: string,
  before: ReadonlyMap<string, M>, current: ReadonlyMap<string, M>, touched: ReadonlySet<string>,
): T[] {
  return rows.filter(row => {
    const old = before.get(row.id)
    return row.workspaceId === workspaceId &&
      (row.projectId === projectId || (old?.workspaceId === workspaceId && old.projectId === projectId)) &&
      !touched.has(row.id) && current.get(row.id) === old
  })
}
