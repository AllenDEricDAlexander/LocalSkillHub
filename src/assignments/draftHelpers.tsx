import { hub, normalizeAssignment, type Asset, type Project, type Tool } from '../platform/api'
import { compatibleForGroupTool, initialDraft, isGroupSubscribed, toggleDraftAssets, toggleGroupSubscription, type AssignmentDraft } from './assignmentModel'

export function saveDraft(project: Project, draft: AssignmentDraft) {
  const base = initialDraft(project)
  return hub('assign', {
    key: project.id,
    ...normalizeAssignment(draft.direct),
    group_assignments: normalizeAssignment(draft.groups),
    previous: normalizeAssignment(base.direct),
    previous_groups: normalizeAssignment(base.groups),
  })
}

export function toggleDraftAssetsForTools(
  draft: AssignmentDraft,
  targetTools: readonly Tool[],
  ids: string[],
  selected: boolean,
  assets: Asset[],
  unsubscribeGroupKey?: string,
): AssignmentDraft {
  let working = draft
  const assetMap = new Map(assets.map((a) => [a.id, a]))
  for (const tool of targetTools) {
    const compatibleIds = ids.filter((id) => {
      if (id.startsWith('subagent/')) return tool === 'codex'
      const asset = assetMap.get(id)
      return asset ? compatibleForGroupTool(asset, tool) : true
    })
    if (compatibleIds.length > 0 || (!selected && unsubscribeGroupKey)) {
      working = toggleDraftAssets(
        working,
        tool,
        compatibleIds,
        selected,
        assets,
        unsubscribeGroupKey,
      )
    }
  }
  return working
}

export function toggleGroupSubscriptionForTools(
  draft: AssignmentDraft,
  targetTools: readonly Tool[],
  groupKey: string,
  assets: Asset[],
): AssignmentDraft {
  const currentlyOn = targetTools.some((t) => isGroupSubscribed(draft, t, groupKey))
  let working = draft
  for (const tool of targetTools) {
    if (!currentlyOn) {
      working = toggleGroupSubscription(working, tool, groupKey, true, assets)
    } else if (isGroupSubscribed(working, tool, groupKey)) {
      working = toggleGroupSubscription(working, tool, groupKey, false, assets, true)
    }
  }
  return working
}

export function Choice({
  label,
  accessibleLabel,
  checked,
  onChange,
  disabled = false,
  partial = false,
}: {
  label?: string
  accessibleLabel?: string
  checked: boolean
  onChange: (selected: boolean) => void
  disabled?: boolean
  partial?: boolean
}) {
  return (
    <label className={'tool-choice' + (disabled ? ' disabled' : '') + (!label ? ' icon-only' : '')}>
      <input
        type="checkbox"
        aria-label={accessibleLabel}
        disabled={disabled}
        checked={checked}
        ref={(el) => {
          if (el) el.indeterminate = partial
        }}
        onChange={(e) => onChange(e.target.checked)}
      />
      {label}
    </label>
  )
}

