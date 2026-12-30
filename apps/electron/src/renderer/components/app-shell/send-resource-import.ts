/** Route remote transfers through the trusted process; local copies retain the export/import flow. */
import type { ElectronAPI, ExportResourcesOptions, ResourceImportMode, ResourceImportResult, Workspace } from '../../../shared/types'

export async function sendResourceToTarget(
  api: Pick<ElectronAPI, 'exportResources' | 'importResources' | 'transferResourceToWorkspace'>,
  source: Pick<Workspace, 'id' | 'remoteServer'>,
  target: Pick<Workspace, 'id' | 'remoteServer'>,
  resourceType: 'source' | 'skill' | 'automation',
  ids: string[],
  mode: ResourceImportMode,
): Promise<{ result: ResourceImportResult; warnings: string[] } | null> {
  if (source.remoteServer || target.remoteServer) {
    return api.transferResourceToWorkspace(source.id, target.id, resourceType, ids, mode)
  }
  const options: ExportResourcesOptions = {}
  if (resourceType === 'source') options.sources = ids
  else if (resourceType === 'skill') options.skills = ids
  else options.automations = ids
  const { bundle, warnings } = await api.exportResources(source.id, options)
  return { result: await api.importResources(target.id, bundle, mode), warnings }
}
