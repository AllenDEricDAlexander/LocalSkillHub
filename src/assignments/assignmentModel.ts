import {
  assignedIds,
  hub,
  linkTools,
  supportsKind,
  tools,
  type ActionResult,
  type Asset,
  type Assignment,
  type Project,
  type Tool,
  type Workspace,
} from '../platform/api'
import { assetGroupKeys } from '../library/catalog'

export function updateAssignment(
  value: Assignment,
  tool: Tool,
  ids: string[],
  selected: boolean,
): Assignment {
  const previous = assignedIds(value, tool)
  return {
    ...value,
    [tool]: selected ? [...new Set([...previous, ...ids])] : previous.filter((id) => !ids.includes(id)),
  }
}

export function sameAssignment(a: Assignment, b: Assignment) {
  return changedTools(a, b).length === 0
}

export function changedTools(a: Assignment, b: Assignment) {
  return tools.filter((tool) => {
    const previous = assignedIds(a, tool)
    const next = assignedIds(b, tool)
    return previous.length !== next.length || previous.some((id) => !next.includes(id))
  })
}

export type AssignmentDraft = {
  direct: Assignment
  groups: Assignment
}

export function initialDraft(project: Project): AssignmentDraft {
  return {
    direct: project.direct_assignments ?? project.assignments,
    groups: project.group_assignments ?? {},
  }
}

export function compatibleForGroupTool(asset: Asset, tool: Tool) {
  if (!supportsKind(tool, asset.kind)) return false
  if (tool === 'claude' && ['synced', 'anthropic-skills'].includes(asset.name.toLowerCase())) {
    return false
  }
  return true
}

export function groupCoveredIds(groupKeys: string[], tool: Tool, assets: Asset[]): string[] {
  if (!groupKeys.length) return []
  const wanted = new Set(groupKeys)
  return assets
    .filter((asset) => compatibleForGroupTool(asset, tool) && assetGroupKeys(asset).some((k) => wanted.has(k)))
    .map((asset) => asset.id)
}

export function resolveDraft(draft: AssignmentDraft, assets: Asset[]): Assignment {
  const result: Assignment = {}
  for (const tool of tools) {
    const explicit = assignedIds(draft.direct, tool)
    const gKeys = assignedIds(draft.groups, tool)
    const covered = groupCoveredIds(gKeys, tool, assets)
    result[tool] = [...new Set([...explicit, ...covered])]
  }
  return result
}

export function isGroupSubscribed(draft: AssignmentDraft, tool: Tool, groupKey: string) {
  return assignedIds(draft.groups, tool).includes(groupKey)
}

export function isAssetViaGroup(draft: AssignmentDraft, tool: Tool, asset: Asset) {
  const gKeys = new Set(assignedIds(draft.groups, tool))
  if (!gKeys.size || !compatibleForGroupTool(asset, tool)) return false
  return assetGroupKeys(asset).some((k) => gKeys.has(k))
}

export function toggleGroupSubscription(
  draft: AssignmentDraft,
  tool: Tool,
  groupKey: string,
  subscribed: boolean,
  assets: Asset[],
  keepCurrentMembersOnDisable = true,
): AssignmentDraft {
  const currentGroups = assignedIds(draft.groups, tool)
  if (subscribed) {
    const nextToolGroups = [...new Set([...currentGroups, groupKey])]
    const covered = new Set(groupCoveredIds([groupKey], tool, assets))
    const cleanedDirect = assignedIds(draft.direct, tool).filter((id) => !covered.has(id))
    return {
      direct: { ...draft.direct, [tool]: cleanedDirect },
      groups: { ...draft.groups, [tool]: nextToolGroups },
    }
  }
  const nextToolGroups = currentGroups.filter((k) => k !== groupKey)
  let nextDirect = assignedIds(draft.direct, tool)
  if (keepCurrentMembersOnDisable) {
    const materialized = groupCoveredIds([groupKey], tool, assets)
    const stillCovered = new Set(groupCoveredIds(nextToolGroups, tool, assets))
    nextDirect = [...new Set([...nextDirect, ...materialized.filter((id) => !stillCovered.has(id))])]
  }
  return {
    direct: { ...draft.direct, [tool]: nextDirect },
    groups: { ...draft.groups, [tool]: nextToolGroups },
  }
}

export function toggleDraftAssets(
  draft: AssignmentDraft,
  tool: Tool,
  ids: string[],
  selected: boolean,
  assets: Asset[],
  unsubscribeGroupKey?: string,
): AssignmentDraft {
  let working = draft
  if (!selected && unsubscribeGroupKey && isGroupSubscribed(working, tool, unsubscribeGroupKey)) {
    working = toggleGroupSubscription(working, tool, unsubscribeGroupKey, false, assets, false)
  }
  if (!selected) {
    // If unchecking specific members that were covered by a subscribed group, drop that group subscription
    // and keep its remaining members in direct assignments.
    const removing = new Set(ids)
    const activeGroups = assignedIds(working.groups, tool)
    for (const gKey of activeGroups) {
      const covered = groupCoveredIds([gKey], tool, assets)
      if (covered.some((id) => removing.has(id))) {
        working = toggleGroupSubscription(working, tool, gKey, false, assets, true)
      }
    }
    return {
      ...working,
      direct: updateAssignment(working.direct, tool, ids, false),
    }
  }
  const covered = new Set(groupCoveredIds(assignedIds(working.groups, tool), tool, assets))
  const toAdd = ids.filter((id) => !covered.has(id))
  return {
    ...working,
    direct: updateAssignment(working.direct, tool, toAdd, true),
  }
}

export function changedDraftTools(original: Project, draft: AssignmentDraft): Tool[] {
  const base = initialDraft(original)
  const directChanged = changedTools(base.direct, draft.direct)
  const groupsChanged = changedTools(base.groups, draft.groups)
  return tools.filter((t) => directChanged.includes(t) || groupsChanged.includes(t))
}

export function sameDraft(original: Project, draft: AssignmentDraft) {
  return changedDraftTools(original, draft).length === 0
}

/**
 * Automatically create safe symlinks ('create' | 'relink') for assets covered by active group subscriptions
 * right after the user creates, imports, pulls, or regroups assets in the desktop app.
 */
export async function autoSyncSubscribedAssets(
  latest: Workspace | undefined,
  affectedIds?: string[],
): Promise<number> {
  if (!latest) return 0
  const assetById = new Map(latest.assets.map((a) => [a.id, a]))
  const filterSet = affectedIds ? new Set(affectedIds) : undefined
  const keysToApply: string[] = []

  for (const row of latest.plan) {
    if (row.action !== 'create' && row.action !== 'relink') continue
    if (filterSet && !filterSet.has(row.asset_id)) continue
    const target = latest.targets.find((t) => t.id === row.target_id)
    const asset = assetById.get(row.asset_id)
    if (!target?.group_assignments || !asset) continue
    const aKeys = assetGroupKeys(asset)
    const coveredBySubscription = linkTools(row).some((tool) => {
      const subscribed = assignedIds(target.group_assignments!, tool)
      return subscribed.some((gk) => aKeys.includes(gk))
    })
    if (coveredBySubscription) keysToApply.push(row.key)
  }

  if (!keysToApply.length) return 0
  const res = await hub<ActionResult>('apply', {
    revision: latest.revision,
    keys: keysToApply,
  })
  return res.applied
}
