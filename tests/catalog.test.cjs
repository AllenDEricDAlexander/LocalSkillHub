const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { test } = require('node:test')

const frontend = resolve(__dirname, '..')

function loadCatalog() {
  // Compile the same functions that the React views import, using the project's
  // existing TypeScript dependency. Keep the generated directory in node_modules
  // so dependency resolution works without changing the app's module settings.
  const directory = mkdtempSync(join(frontend, 'node_modules', '.catalog-test-'))
  try {
    writeFileSync(join(directory, 'package.json'), '{"type":"commonjs"}')
    execFileSync(
      process.execPath,
      [
        join(frontend, 'node_modules', 'typescript', 'bin', 'tsc'),
        '--target',
        'es2022',
        '--module',
        'commonjs',
        '--moduleResolution',
        'node',
        '--skipLibCheck',
        '--jsx',
        'react-jsx',
        '--noEmitOnError',
        '--outDir',
        directory,
        'src/app/state.ts',
        'src/platform/index.ts',
        'src/library/index.ts',
        'src/sources/index.ts',
        'src/assignments/index.ts',
        'src/management/index.ts',
        'src/usage/index.ts',
        'src/hooks/index.ts',
        'src/ecosystem/index.ts',
        'src/i18n/index.ts',
      ],
      { cwd: frontend, stdio: 'inherit' },
    )
    return {
      ...require(join(directory, 'app', 'state.js')),
      ...require(join(directory, 'platform', 'index.js')),
      ...require(join(directory, 'library', 'index.js')),
      ...require(join(directory, 'sources', 'index.js')),
      ...require(join(directory, 'assignments', 'index.js')),
      ...require(join(directory, 'management', 'index.js')),
      ...require(join(directory, 'usage', 'index.js')),
      ...require(join(directory, 'hooks', 'index.js')),
      ...require(join(directory, 'ecosystem', 'index.js')),
      ...require(join(directory, 'ecosystem', 'PluginsPage.js')),
      ...require(join(directory, 'i18n', 'index.js')),
      localeDictionaries: {
        en: require(join(directory, 'i18n', 'locales', 'en.js')).en,
        fr: require(join(directory, 'i18n', 'locales', 'fr.js')).fr,
        ru: require(join(directory, 'i18n', 'locales', 'ru.js')).ru,
        es: require(join(directory, 'i18n', 'locales', 'es.js')).es,
        ar: require(join(directory, 'i18n', 'locales', 'ar.js')).ar,
      },
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const {
  canPull, comparedItems, statusText, releaseQueue, upstreamGroups,
  defaults,
  assignments,
  repoKey,
  upstreamOptions,
  results,
  groupResources,
  groupResourcesBy,
  matchesScope,
  matchesTool,
  toolFilterOptions,
  scopeOptions,
  toggleVisible,
  usageSummary,
  libraryStats,
  trendBuckets,
  tools,
  toolNames,
  orderedTools,
  hiddenToolsSet,
  visibleTools,
  moveArrayItem,
  usageTools,
  normalizeAssignment,
  assignedIds,
  supportsKind,
  linkTools,
  scopeNames,
  scopeDetails,
  changedTools,
  sameAssignment,
  updateAssignment,
  initialDraft,
  resolveDraft,
  toggleGroupSubscription,
  toggleDraftAssets,
  isGroupSubscribed,
  isAssetViaGroup,
  groupSubscriptions,
  describeGroupKey,
  globalResourcePath,
  projectAgentPath,
  allToolPaths,
  sharedDirectory,
  effectivePath,
  Assignments,
  AssignPicker,
  Projects,
  LinkSyncModal,
  Settings,
  GitPage,
  HistoryPage,
  Usage,
  HooksPage,
  PromptsPage,
  McpPage,
  PluginsPage,
  PluginScanModal,
  sortPluginCandidates,
  buildPluginScanSourceGroups,
  filterPluginCandidates,
  selectOnlyPluginCandidates,
  addImportablePluginCandidates,
  HubContext,
  readStoredSet,
  writeStoredSet,
  LOCALES,
  getLocale,
  setLocale,
  localeMeta,
  t,
  translateBackendText,
  localeDictionaries,
} = loadCatalog()

const antDesignRepo = { provider: 'github', repo: 'ant-design/antd-skill' }
const textToCadRepo = { provider: 'github', repo: 'earthtojake/text-to-cad' }
const differentOwnerRepo = { provider: 'github', repo: 'different-owner/antd-skill' }
const skillHubRepo = { provider: 'skillhub', repo: antDesignRepo.repo }

function skill(slug, name, coordinate, fields = {}) {
  return {
    id: `skill/${slug}`,
    kind: 'skill',
    slug,
    name,
    category: '前端',
    origin: coordinate?.provider === 'github' ? 'GitHub' : coordinate ? 'SkillHub' : '本地',
    origin_tags: [],
    imported_scope: 'Codex 全局',
    summary: '',
    upstream: coordinate && {
      channel: 'default',
      path: `skills/${name}`,
      revision: '',
      ref: 'main',
      digest: '',
      modified: false,
      ...coordinate,
    },
    tags: [],
    description: '',
    updated_at: '',
    files: 1,
    source: `library/skill/${slug}/${name}`,
    ...fields,
  }
}

const antDesign = [
  skill('ant-design', 'ant-design', antDesignRepo, { tags: ['React'], summary: '组件咨询' }),
  skill('antd', 'antd', antDesignRepo, { tags: ['React'], summary: '组件开发' }),
  skill(
    'stellar-ant-design',
    'ant-design',
    { ...antDesignRepo, channel: 'stellar', ref: 'release' },
    { tags: ['React'], summary: '项目组件咨询' },
  ),
  skill(
    'stellar-antd',
    'antd',
    { ...antDesignRepo, channel: 'stellar', ref: 'release' },
    { tags: ['React'], summary: '项目组件开发' },
  ),
]

const textToCad = [
  'cad',
  'render',
  'sendcutsend',
  'engineering-drawing',
  'fea',
  'implicits',
  'pcb',
  'print3d',
  'robot-simulation',
].map((name) =>
  skill(
    `elderlywatch-${name}`,
    name,
    { ...textToCadRepo, channel: 'elderlywatch' },
    {
      category: '工程制造',
      tags: ['CAD'],
    },
  ),
)

const localAntDesign = skill('local-antd', 'antd', null)
// Legacy assets may omit upstream entirely.
const unboundCad = skill('local-cad', 'cad', undefined)
const otherAntDesign = skill('other-antd', 'antd', differentOwnerRepo)
const skillHubAntDesign = skill('skillhub-antd', 'antd', skillHubRepo)
const prefixMatch = skill('antd-extras', 'antd', { provider: 'github', repo: 'ant-design/antd-skill-extras' })

const assets = [
  ...antDesign,
  ...textToCad,
  localAntDesign,
  unboundCad,
  otherAntDesign,
  skillHubAntDesign,
  prefixMatch,
]
const targets = [
  { id: 'global', name: '全局', path: null, assignments: { codex: [], claude: [] } },
  {
    id: 'stellar',
    name: 'Stellar-Enclosure',
    path: null,
    assignments: { codex: antDesign.slice(2).map((a) => a.id), claude: [] },
  },
  {
    id: 'elderlywatch',
    name: 'elderlywatch',
    path: null,
    assignments: { codex: textToCad.map((a) => a.id), claude: [] },
  },
]

const assigned = assignments(assets, targets)
const filter = (fields = {}) => results(assets, { ...defaults, ...fields }, assigned, targets)
const ids = (items) => items.map((a) => a.id).sort()

test('repository identity uses the full repository name and its provider across channels', () => {
  assert.equal(repoKey(antDesignRepo), repoKey({ provider: 'github', repo: 'ANT-DESIGN/Antd-Skill' }))
  assert.equal(repoKey(antDesignRepo), repoKey(antDesign[2].upstream))
  assert.notEqual(repoKey(antDesignRepo), repoKey(differentOwnerRepo))
  assert.notEqual(repoKey(antDesignRepo), repoKey(skillHubRepo))
})

test('options aggregate four Ant Design variants and nine text-to-cad skills by upstream', () => {
  const options = upstreamOptions(assets)
  const byKey = new Map(options.map((option) => [option.key, option]))
  assert.equal(options.length, 5)
  assert.deepEqual(byKey.get(repoKey(antDesignRepo)), {
    key: repoKey(antDesignRepo),
    ...antDesignRepo,
    count: 4,
  })
  assert.deepEqual(byKey.get(repoKey(textToCadRepo)), {
    key: repoKey(textToCadRepo),
    ...textToCadRepo,
    count: 9,
  })
  assert.equal(byKey.get(repoKey(differentOwnerRepo)).count, 1)
  assert.equal(byKey.get(repoKey(skillHubRepo)).count, 1)
  assert.deepEqual(upstreamOptions([localAntDesign, unboundCad]), [])
  assert.deepEqual(upstreamOptions([]), [])
})

test('repository counts ignore repeated IDs and merge case variants without losing independent skills', () => {
  const caseVariant = {
    ...antDesign[3],
    upstream: { ...antDesign[3].upstream, repo: 'ANT-DESIGN/Antd-Skill' },
  }
  const options = upstreamOptions([...antDesign.slice(0, 3), caseVariant, antDesign[0]])
  assert.deepEqual(options, [{ key: repoKey(antDesignRepo), ...antDesignRepo, count: 4 }])
})

test('resource groups follow upstream identity and local purpose, including linked Subagents', () => {
  const agent = { ...antDesign[0], kind: 'subagent', id: 'subagent/review', name: 'review' }
  const localBackendAgent = { ...agent, id: 'subagent/api', category: '后端', upstream: undefined }
  const input = [...antDesign, ...textToCad, skillHubAntDesign, agent, localBackendAgent, localAntDesign, unboundCad]
  const grouped = groupResources(input)
  const byKey = new Map(grouped.map((group) => [group.key, group]))
  assert.equal(grouped.length, 5)
  assert.equal(byKey.get(repoKey(antDesignRepo)).source, 'GitHub')
  assert.deepEqual(byKey.get(repoKey(antDesignRepo)).assets, [...antDesign, agent])
  assert.deepEqual(byKey.get(repoKey(textToCadRepo)).assets, textToCad)
  assert.equal(byKey.get(repoKey(skillHubRepo)).source, 'SkillHub')
  assert.deepEqual(byKey.get(repoKey(skillHubRepo)).assets, [skillHubAntDesign])
  assert.deepEqual(byKey.get('local:前端').assets, [localAntDesign, unboundCad])
  assert.deepEqual(byKey.get('local:后端').assets, [localBackendAgent])
  assert.deepEqual(ids(grouped.flatMap((group) => group.assets)), ids(input))
  assert.deepEqual(upstreamOptions([agent]), [{ key: repoKey(antDesignRepo), ...antDesignRepo, count: 1 }])
  const visible = filter({ upstream: repoKey(antDesignRepo), query: '组件开发', scope: 'stellar' })
  const filteredGroup = groupResources(visible)[0]
  assert.equal(filteredGroup.key, repoKey(antDesignRepo))
  assert.deepEqual(filteredGroup.assets, [antDesign[3]])
  const previous = new Set([agent.id, antDesign[0].id])
  const selected = toggleVisible(previous, ids(filteredGroup.assets), true)
  assert.deepEqual(selected, new Set([agent.id, antDesign[0].id, antDesign[3].id]))
  assert.deepEqual(toggleVisible(selected, ids(filteredGroup.assets), false), previous)
  assert.deepEqual(groupResources([]), [])
  const customSkill = { ...localAntDesign, group: ' 我的工具 ' }
  const customAgent = { ...localBackendAgent, group: '我的工具' }
  const customRemote = { ...agent, group: '我的工具' }
  assert.deepEqual(groupResources([customSkill, customAgent, customRemote, unboundCad]), [
    { key: repoKey(antDesignRepo), title: antDesignRepo.repo, source: 'GitHub', custom: false, assets: [customRemote] },
    { key: 'local:前端', title: '前端', source: '本地', custom: false, assets: [unboundCad] },
    { key: 'local-group:我的工具', title: '我的工具', source: '本地', custom: true, assets: [customSkill, customAgent] },
  ])
  const customSearch = results([customSkill, customAgent, customRemote, unboundCad], { ...defaults, query: '我的工具' }, new Map(), targets)
  assert.deepEqual(ids(customSearch), ids([customSkill, customAgent]))
})

test('exact upstream filtering retains same-name versions and excludes other repositories', () => {
  assert.equal(defaults.upstream, '')
  assert.deepEqual(ids(filter()), ids(assets))
  assert.deepEqual(ids(filter({ upstream: repoKey(antDesignRepo) })), ids(antDesign))
  assert.deepEqual(ids(filter({ upstream: repoKey(textToCadRepo) })), ids(textToCad))
  assert.deepEqual(ids(filter({ upstream: repoKey(skillHubRepo) })), [skillHubAntDesign.id])
  assert.deepEqual(filter({ upstream: repoKey({ provider: 'github', repo: 'missing/repo' }) }), [])
})

test('upstream combines with the existing keyword, category, tag, provider and project filters', () => {
  const upstream = repoKey(antDesignRepo)
  assert.deepEqual(
    ids(filter({ upstream, scope: 'stellar', origin: 'GitHub', category: '前端', tag: 'React' })),
    ids(antDesign.slice(2)),
  )
  assert.deepEqual(ids(filter({ upstream, scope: 'stellar', query: '组件开发' })), [antDesign[3].id])
  assert.deepEqual(
    ids(filter({ upstream: repoKey(textToCadRepo), scope: 'elderlywatch', tag: 'CAD' })),
    ids(textToCad),
  )
  assert.deepEqual(filter({ upstream, origin: 'SkillHub' }), [])
  assert.deepEqual(filter({ upstream, kind: 'subagent' }), [])
  assert.deepEqual(filter({ upstream, scope: 'elderlywatch' }), [])
  assert.deepEqual(filter({ upstream, tag: 'CAD' }), [])
})

test('select all and clear in a filtered repository preserve hidden selections', () => {
  const previous = new Set([antDesign[0].id, textToCad[0].id])
  const visibleIds = ids(filter({ upstream: repoKey(antDesignRepo) }))
  const selected = toggleVisible(previous, visibleIds, true)
  assert.deepEqual([...selected].sort(), [...visibleIds, textToCad[0].id].sort())
  assert.deepEqual(previous, new Set([antDesign[0].id, textToCad[0].id]))
  assert.deepEqual(toggleVisible(selected, visibleIds, false), new Set([textToCad[0].id]))
  assert.deepEqual(toggleVisible(previous, [], true), previous)
  assert.deepEqual(toggleVisible(previous, [], false), previous)
})

const usageFilters = {
  period: '7',
  tool: '',
  target: '',
  upstream: repoKey(antDesignRepo),
  query: '',
  showUnused: true,
  sort: 'calls',
}
const today = new Date(2026, 0, 2, 0, 15)
function usageDay(asset, date, tool, target_id, calls, reads) {
  return { asset_id: asset.id, date, tool, target_id, calls, reads, last_used: date + 'T12:00:00Z' }
}
const daily = [
  usageDay(antDesign[0], '2025-12-26', 'codex', 'global', 100, 0),
  usageDay(antDesign[0], '2025-12-27', 'codex', 'global', 2, 1),
  usageDay(antDesign[0], '2026-01-01', 'claude', 'global', 1, 0),
  usageDay(antDesign[2], '2026-01-02', 'codex', 'stellar', 0, 6),
  usageDay(textToCad[0], '2026-01-02', 'codex', 'watch', 9, 4),
]

test('usage range follows local calendar days and keeps same-name versions separate', () => {
  const stats = usageSummary(assets, { daily, recent: [] }, usageFilters, today)
  assert.equal(stats.days.length, 7)
  assert.equal(stats.days[0], '2025-12-27')
  assert.equal(stats.days.at(-1), '2026-01-02')
  assert.deepEqual(stats.totals, { calls: 3, reads: 7 })
  assert.equal(stats.ordered.length, 4)
  assert.equal(stats.used, 2)
  assert.deepEqual(
    stats.ordered.slice(0, 2).map((entry) => entry.asset.id),
    [antDesign[0].id, antDesign[2].id],
  )
  assert.equal(stats.ordered[0].rows.length, 2)
  const chart = trendBuckets(stats.rows, stats.days)
  assert.deepEqual(chart[1], { date: '2025-12-28', calls: 0, reads: 0 })
  assert.deepEqual(chart.at(-1), { date: '2026-01-02', calls: 0, reads: 6 })
})

test('usage filters, ranking, unused entries and missing months agree', () => {
  const select = (filters) => usageSummary(assets, { daily, recent: [] }, { ...usageFilters, ...filters }, today)
  const stats = select({ period: '30', tool: 'codex', target: 'stellar', showUnused: false })
  assert.equal(stats.days.length, 30)
  assert.equal(stats.ordered.length, 1)
  assert.deepEqual(stats.totals, { calls: 0, reads: 6 })
  assert.equal(select({ sort: 'reads' }).ordered[0].asset.id, antDesign[2].id)
  assert.equal(select({ query: 'stellar-ant-design' }).matching.length, 1)
  assert.equal(select({ period: '' }).totals.calls, 103)
  assert.deepEqual(trendBuckets([daily[0], { ...daily[3], date: '2026-02-01' }], []), [
    { date: '2025-12', calls: 100, reads: 0 },
    { date: '2026-01', calls: 0, reads: 0 },
    { date: '2026-02', calls: 0, reads: 6 },
  ])
})

test('today and trailing 24 hours use exact hits for charts, ranking and detail, never whole daily totals', () => {
  const hour = 3_600_000
  const end = today.getTime()
  const cutoff = end - 24 * hour
  const midnight = new Date(today).setHours(0, 0, 0, 0)
  function hit(ms, read = false, asset = antDesign[0], tool = 'codex', target = 'global') {
    return {
      ...usageDay(asset, ms < midnight ? '2026-01-01' : '2026-01-02', tool, target, read ? 0 : 1, read ? 1 : 0),
      last_used: new Date(ms).toISOString(),
    }
  }
  const recent = [
    hit(cutoff - 1), hit(cutoff), hit(cutoff + hour, true),
    hit(midnight - 1), hit(midnight), hit(end, true, antDesign[2], 'claude', 'stellar'),
    hit(end, true, textToCad[0]), hit(end + 1),
  ]
  const summarize = (period, extra = {}, now = today) =>
    usageSummary(assets, { daily, recent }, { ...usageFilters, period, ...extra }, now)
  const local = summarize('today')
  assert.deepEqual(local.totals, { calls: 1, reads: 1 })
  assert.equal(local.used, 2)
  assert.equal(local.buckets.length, 1)
  assert.equal(local.buckets[0].hour, '00:00')
  assert.equal(local.ranking.get(antDesign[0].id).rows.length, 1)
  const rolling = summarize('24h')
  assert.deepEqual(rolling.totals, { calls: 3, reads: 2 })
  assert.equal(rolling.buckets.length, 24)
  assert.equal(rolling.buckets[0].calls, 1)
  assert.equal(rolling.buckets[1].reads, 1)
  assert.equal(rolling.buckets[2].reads, 0)
  assert.equal(rolling.buckets[23].calls, 2)
  assert.equal(rolling.buckets[23].reads, 1)
  assert.equal(rolling.ordered[0].rows.length, 4)
  assert.equal(rolling.ordered[0].lastUsed, new Date(midnight).toISOString())
  assert.equal(summarize('24h', { tool: 'claude', target: 'stellar', showUnused: false }).ordered.length, 1)
  assert.deepEqual(summarize('today', { target: 'stellar' }).totals, { calls: 0, reads: 1 })
  assert.equal(summarize('24h', {}, new Date(end + hour)).buckets[0].reads, 1)
  assert.equal(summarize('today', {}, new Date(midnight)).totals.calls, 1)
  assert.deepEqual(summarize('7').totals, { calls: 3, reads: 7 })
  assert.equal(usageSummary(assets, undefined, { ...usageFilters, period: '24h' }, today).used, 0)
})

test('all fifteen tools preserve legacy assignments and expose Codable subagents only to Codex', () => {
  assert.deepEqual(tools, ['codex', 'claude', 'gemini', 'grok', 'opencode', 'openclaw', 'hermes', 'pi', 'minimax', 'kimi', 'deepseek', 'agy', 'omp', 'copilot', 'workbuddy'])
  assert.deepEqual(usageTools, ['codex', 'claude'])
  const old = { codex: ['skill/demo'], claude: [] }
  const normalized = normalizeAssignment(old)
  assert.equal(Object.keys(normalized).length, tools.length)
  assert.deepEqual(assignedIds(normalized, 'codex'), ['skill/demo'])
  assert.deepEqual(assignedIds(old, 'workbuddy'), [])
  assert.deepEqual(tools.filter((tool) => supportsKind(tool, 'subagent')), tools)
  assert.ok(tools.every((tool) => supportsKind(tool, 'skill')))
  assert.equal(sameAssignment(old, normalized), true)
})

test('tool switch and partial unassignment retain all the other draft selections', () => {
  const original = { codex: ['skill/a'], claude: ['skill/b'], opencode: ['skill/a'] }
  let draft = updateAssignment(original, 'gemini', ['skill/a', 'skill/b'], true)
  draft = updateAssignment(draft, 'workbuddy', ['skill/b'], true)
  draft = updateAssignment(draft, 'gemini', ['skill/b'], false)
  assert.deepEqual(assignedIds(draft, 'codex'), ['skill/a'])
  assert.deepEqual(assignedIds(draft, 'opencode'), ['skill/a'])
  assert.deepEqual(assignedIds(draft, 'gemini'), ['skill/a'])
  assert.deepEqual(assignedIds(draft, 'workbuddy'), ['skill/b'])
  assert.deepEqual(changedTools(original, draft), ['gemini', 'workbuddy'])
  assert.equal(sameAssignment(updateAssignment(draft, 'gemini', ['skill/a'], true), draft), true)
  draft = updateAssignment(draft, 'gemini', ['skill/a'], false)
  draft = updateAssignment(draft, 'workbuddy', ['skill/b'], false)
  assert.equal(sameAssignment(draft, original), true)
})

test('scope calculations include all assigned tools and count one project once', () => {
  const asset = antDesign[0]
  const targets = [
    { id: 'global', name: '全局', path: null, assignments: { codex: [asset.id], grok: [asset.id] } },
    { id: 'demo', name: 'Demo', path: '/demo', assignments: { hermes: [asset.id], opencode: [asset.id], workbuddy: [asset.id] } },
  ]
  const scopes = assignments([asset], targets).get(asset.id)
  assert.deepEqual(scopeNames(asset, scopes), ['全局 · 2 个工具', 'Demo'])
  assert.deepEqual(scopeDetails(asset, scopes), ['全局 · Codex、Grok', 'Demo · OpenCode、Hermes、WorkBuddy'])
  assert.deepEqual(results([asset], { ...defaults, query: 'WorkBuddy', scope: 'demo' }, assignments([asset], targets), targets), [asset])
  assert.deepEqual(linkTools({ tool: 'codex', tools: ['codex', 'gemini'] }), ['codex', 'gemini'])
  assert.deepEqual(linkTools({ tool: 'claude' }), ['claude'])
})

test('tool configuration paths distinguish unset entries and shared directories', () => {
  const dirs = allToolPaths({ codex: '.agents/skills', gemini: '.agents/skills', workbuddy: '.codebuddy/skills' })
  assert.deepEqual(sharedDirectory(dirs, 'codex', 'macOS'), ['gemini'])
  assert.deepEqual(sharedDirectory(dirs, 'claude', 'Linux'), [])
  assert.deepEqual(sharedDirectory(allToolPaths({ codex: '.AGENTS\\SKILLS\\', gemini: '.agents/skills' }), 'codex', 'Windows'), ['gemini'])
  assert.equal(effectivePath('', '.agents/skills'), '.agents/skills')
  assert.equal(effectivePath(' .custom/skills ', ''), '.custom/skills')
  assert.equal(globalResourcePath('/home/demo/.gemini/', 'skill', 'Linux'), '/home/demo/.gemini/skills')
  assert.equal(globalResourcePath('C:\\Users\\Demo\\.codex\\', 'subagent', 'Windows'), 'C:\\Users\\Demo\\.codex\\agents')
  assert.equal(
    globalResourcePath('/home/demo/.gemini/config', 'subagent', 'Linux', 'agy'),
    '/home/demo/.gemini/config/plugins/localskillhub-agents/agents',
  )
  assert.equal(projectAgentPath('claude'), '.claude/agents')
  assert.equal(projectAgentPath('copilot'), '.github/agents')
  assert.equal(projectAgentPath('agy'), '.agents/plugins/localskillhub-agents/agents')
  assert.equal(globalResourcePath('', 'skill', 'Linux'), '')
})

test('assignment, bulk, settings and shared plan render actual fifteen-tool controls', () => {
  const React = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const skill = antDesign[0]
  const subagent = { ...skill, id: 'subagent/demo', kind: 'subagent', name: 'demo-subagent', slug: 'demo' }
  const target = { id: 'global', name: '全局', path: null, assignments: { codex: [skill.id], claude: [] } }
  const paths = allToolPaths({ codex: '/home/demo/.codex', claude: '/home/demo/.claude' })
  const dirs = allToolPaths({ codex: '.agents/skills', gemini: '.agents/skills' })
  const sharedRow = {
    key: 'shared', action: 'keep', asset_id: skill.id, name: skill.name, target_id: 'global',
    target_name: '全局', tool: 'codex', tools: ['codex', 'gemini'], source: '/library/demo',
    destination: '/project/.agents/skills/demo', reason: '共享目录',
  }
  const noop = () => {}
  const ctx = {
    data: {
      root: '/hub', platform: 'Linux', targets: [target], assets: [skill, subagent],
      homes: paths, defaults: paths, project_dirs: dirs, default_project_dirs: dirs,
      issues: [], plan: [sharedRow], revision: 'demo-revision',
    },
    go: noop, refresh: async () => {}, notify: noop, checked: new Set(), setChecked: noop, target: 'global',
  }
  function render(component, props = {}) {
    return renderToStaticMarkup(React.createElement(HubContext.Provider, { value: ctx }, React.createElement(component, props)))
  }
  const global = render(Assignments, { project: target })
  for (const key of tools) assert.ok(global.includes('value="' + key + '"'), 'tool option ' + key)
  assert.equal((global.match(/type="checkbox"/g) || []).length, 4)
  assert.match(global, /aria-label="Codex · 选择分组 GitHub · ant-design\/antd-skill"/)
  assert.match(global, /已选 1 \/ 2 项/)
  assert.match(global, /收起全部分组/)
  assert.equal((global.match(/role="rowgroup"/g) || []).length, 1)
  const local = { ...skill, name: 'team-skill', id: 'skill/team', upstream: null, group: '我的工具' }
  ctx.data.assets.push(local)
  ctx.preferredTool = 'claude'
  const claude = render(Assignments, { project: target })
  assert.match(claude, /Claude Code · 选择分组 本地自定义分组 · 我的工具/)
  assert.match(claude, /Claude Code · 选择分组 GitHub · ant-design\/antd-skill/)
  assert.match(claude, /demo-subagent/)
  ctx.data.assets.pop()
  delete ctx.preferredTool
  const picker = render(AssignPicker, { ids: [skill.id], close: noop })
  assert.ok(!picker.includes('已有同名资源'))
  ctx.data.assets.push(antDesign[2])
  const sibling = render(AssignPicker, { ids: [antDesign[2].id], close: noop })
  assert.ok(sibling.includes('已有同名资源 · default (ant-design)'))
  assert.ok(sibling.includes('保存会保留已有的同名资源'))
  const bulk = render(AssignPicker, { ids: [skill.id, antDesign[2].id], close: noop })
  assert.ok(bulk.includes('已选资源中有同名资源'))
  assert.equal((picker.match(/type="checkbox"/g) || []).length, 1)
  for (const key of tools) assert.ok(picker.includes('value="' + key + '"'), 'bulk tool ' + key)
  const subagentOnly = render(AssignPicker, { ids: [subagent.id], close: noop })
  for (const key of tools) assert.ok(subagentOnly.includes('value="' + key + '"'), 'subagent tool ' + key)
  const settings = render(Settings)
  assert.ok(settings.includes('15 个工具'))
  for (const name of Object.values(toolNames)) assert.ok(settings.includes(name), 'settings tool ' + name)
  assert.ok(settings.includes('项目目录与 Gemini CLI 共用'))
  assert.ok(settings.includes('待配置'))

  // Integrated LinkSyncModal inside Global & Project Management replaces standalone Plan page
  const syncModal = render(LinkSyncModal, { scopeMode: 'global', title: '全局分配 · 链接状态与同步', close: noop })
  assert.ok(syncModal.includes('Codex、Gemini CLI'))
  assert.ok(syncModal.includes('已链接'))
  ctx.data.plan = []
  const emptySync = render(LinkSyncModal, { scopeMode: 'projects', title: '项目链接状态与同步', close: noop })
  assert.ok(emptySync.includes('暂无链接项'))

  // Project detail defaults to showing ONLY used skills when project has assignments
  const activeProject = {
    id: 'demo-proj',
    name: 'DemoProj',
    path: '/workspace/demo-proj',
    assignments: { codex: [skill.id], claude: [] },
  }
  ctx.data.targets = [target, activeProject]
  ctx.target = 'demo-proj'
  const projDetail = render(Projects)
  assert.ok(projDetail.includes('共启用 1 项资源'))
  assert.ok(projDetail.includes(skill.name))
  // Unassigned subagent is NOT shown by default when opening a project with active skills
  assert.ok(!projDetail.includes('demo-subagent'))
  assert.match(projDetail, /本项目已用<span>1<\/span>/)
  assert.match(projDetail, /全部资源<span>3<\/span>/)
  assert.match(projDetail, /未分配<span>2<\/span>/)
})

test('scope filter strictly matches active assignments instead of historical imported_scope, plus tool/group/sort modes', () => {
  // unboundCad has imported_scope = 'Codex 全局' but is NOT assigned to global!
  assert.equal(matchesScope(unboundCad, [], 'global', targets), false)
  assert.equal(matchesScope(unboundCad, [], '-none', targets), true)
  assert.equal(matchesScope(unboundCad, [], '-assigned', targets), false)
  assert.equal(matchesScope(antDesign[2], assigned.get(antDesign[2].id), '-assigned', targets), true)
  assert.equal(matchesScope(antDesign[2], assigned.get(antDesign[2].id), '-projects', targets), true)
  assert.equal(matchesScope(antDesign[2], assigned.get(antDesign[2].id), 'stellar', targets), true)

  const opts = scopeOptions(assets, targets)
  const byVal = new Map(opts.map((o) => [o.value, o.count]))
  assert.equal(byVal.get('global'), 0)
  assert.equal(byVal.get('stellar'), 2)
  assert.equal(byVal.get('elderlywatch'), 9)
  assert.equal(byVal.get('-assigned'), 11)
  assert.equal(byVal.get('-none'), assets.length - 11)

  // Tool filter options only list tools with >0 assigned resources
  const tOpts = toolFilterOptions(assets, targets)
  assert.deepEqual(tOpts, [{ tool: 'codex', label: 'Codex', count: 11 }])
  assert.equal(matchesTool(antDesign[2], targets, 'codex'), true)
  assert.equal(matchesTool(antDesign[2], targets, 'claude'), false)
  assert.equal(matchesTool(unboundCad, targets, '-none'), true)

  // Multi-mode grouping: category, scope, and flat (none)
  const byCat = groupResourcesBy(assets, 'category', assigned, targets)
  assert.deepEqual(
    byCat.map((g) => [g.title, g.assets.length]),
    [
      ['前端', assets.length - 9],
      ['工程制造', 9],
    ],
  )
  const byScope = groupResourcesBy(assets, 'scope', assigned, targets)
  assert.deepEqual(
    byScope.map((g) => [g.title, g.assets.length]),
    [
      ['Stellar-Enclosure', 2],
      ['elderlywatch', 9],
      ['未分配', assets.length - 11],
    ],
  )
  const flat = groupResourcesBy(assets, 'none', assigned, targets)
  assert.equal(flat.length, 1)
  assert.equal(flat[0].assets.length, assets.length)
})

test('libraryStats aggregates category, tag, source, upstream, project and tool breakdowns alongside usage', () => {
  const usage = usageSummary(assets, { daily, recent: [] }, { ...usageFilters, upstream: '', period: '' }, today)
  const stats = libraryStats(assets, targets, usage.ranking)
  assert.equal(stats.overview.total, assets.length)
  assert.equal(stats.overview.assigned, 11)
  assert.equal(stats.overview.unassigned, assets.length - 11)
  assert.equal(stats.byCategory.length, 2)
  const fe = stats.byCategory.find((c) => c.category === '前端')
  const cad = stats.byCategory.find((c) => c.category === '工程制造')
  assert.equal(fe.calls, 103)
  assert.equal(fe.reads, 7)
  assert.equal(cad.total, 9)
  assert.equal(cad.assigned, 9)
  assert.equal(cad.calls, 9)
  assert.equal(stats.byTag.find((t) => t.tag === 'CAD').total, 9)
  assert.equal(stats.byTag.find((t) => t.tag === 'React').total, 4)
  assert.equal(stats.byTarget.find((t) => t.id === 'elderlywatch').total, 9)
  assert.equal(stats.byTool[0].tool, 'codex')
  assert.equal(stats.byTool[0].uniqueTotal, 11)

  // Category filter in usageSummary
  const cadUsage = usageSummary(
    assets,
    { daily, recent: [] },
    { ...usageFilters, upstream: '', period: '', category: '工程制造' },
    today,
  )
  assert.equal(cadUsage.matching.length, 9)
  assert.deepEqual(cadUsage.totals, { calls: 9, reads: 4 })

  // Usage & HistoryPage SSR smoke check
  const React = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const noop = () => {}
  const paths = allToolPaths({ codex: '/home/demo/.codex', claude: '/home/demo/.claude' })
  const ctx = {
    data: {
      root: '/hub', platform: 'Linux', targets, assets,
      homes: paths, defaults: paths, project_dirs: paths, default_project_dirs: paths,
      issues: [], plan: [], revision: 'r1',
    },
    go: noop, refresh: async () => {}, notify: noop, checked: new Set(), setChecked: noop, target: '',
  }
  const usageHtml = renderToStaticMarkup(React.createElement(HubContext.Provider, { value: ctx }, React.createElement(Usage)))
  assert.ok(usageHtml.includes('统计分析'))
  assert.ok(usageHtml.includes('按用途分类 (2)'))
  assert.ok(usageHtml.includes('工程制造'))
  const historyHtml = renderToStaticMarkup(React.createElement(HubContext.Provider, { value: ctx }, React.createElement(HistoryPage)))
  assert.ok(historyHtml.includes('操作记录'))

  // SSR-safe stored set helper
  assert.deepEqual([...readStoredSet('lsh-collapsed:test')], [])
  writeStoredSet('lsh-collapsed:test', new Set(['g1']))
})

test('HooksPage SSR smoke check and multi-tool hook events appear in usageSummary and libraryStats', () => {
  const React = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const noop = () => {}
  const paths = allToolPaths({ codex: '/home/demo/.codex', gemini: '/home/demo/.gemini' })
  const multiTargets = [
    { id: 'global', name: '全局', path: null, assignments: { gemini: [antDesign[0].id], agy: [antDesign[0].id] } },
  ]
  const ctx = {
    data: {
      root: '/hub', platform: 'Linux', targets: multiTargets, assets,
      homes: paths, defaults: paths, project_dirs: paths, default_project_dirs: paths,
      issues: [], plan: [], revision: 'r-hooks',
    },
    go: noop, refresh: async () => {}, notify: noop, checked: new Set(), setChecked: noop, target: '',
  }
  const hooksHtml = renderToStaticMarkup(
    React.createElement(HubContext.Provider, { value: ctx }, React.createElement(HooksPage)),
  )
  assert.ok(hooksHtml.includes('Hook 绑定'))

  const hookRows = [
    usageDay(antDesign[0], '2026-01-01', 'gemini', 'global', 3, 0),
    usageDay(antDesign[0], '2026-01-02', 'agy', 'global', 0, 2),
  ]
  const summary = usageSummary(
    assets,
    { daily: hookRows, recent: [] },
    { ...usageFilters, period: '7', assignedTool: 'gemini', targets: multiTargets },
    today,
  )
  assert.deepEqual(summary.totals, { calls: 3, reads: 0 })
  const fullSummary = usageSummary(assets, { daily: hookRows, recent: [] }, { ...usageFilters, period: '7' }, today)
  const lib = libraryStats(assets, multiTargets, fullSummary.ranking)
  assert.equal(lib.byTool.find((t) => t.tool === 'gemini').calls, 3)
  assert.equal(lib.byTool.find((t) => t.tool === 'agy').reads, 2)
})

test('group auto-inclusion resolves new members dynamically and transitions cleanly when unchecking single member', () => {
  const gKey = repoKey(antDesignRepo)
  const baseProj = {
    id: 'demo',
    name: 'Demo',
    path: '/demo',
    assignments: {},
    direct_assignments: { codex: [localAntDesign.id] },
    group_assignments: {},
  }
  let draft = initialDraft(baseProj)
  assert.equal(isGroupSubscribed(draft, 'codex', gKey), false)

  // Enable auto-inclusion for ant-design/antd-skill
  draft = toggleGroupSubscription(draft, 'codex', gKey, true, assets)
  assert.equal(isGroupSubscribed(draft, 'codex', gKey), true)
  assert.equal(isAssetViaGroup(draft, 'codex', antDesign[0]), true)
  assert.equal(isAssetViaGroup(draft, 'codex', localAntDesign), false)
  const resolved1 = resolveDraft(draft, assets)
  assert.deepEqual(
    assignedIds(resolved1, 'codex').sort(),
    [localAntDesign.id, ...antDesign.map((a) => a.id)].sort(),
  )

  // A brand-new upstream skill arriving later in the same repo is included automatically!
  const futureSkill = skill('future-antd', 'future-antd', antDesignRepo)
  const resolvedWithFuture = resolveDraft(draft, [...assets, futureSkill])
  assert.ok(assignedIds(resolvedWithFuture, 'codex').includes(futureSkill.id))

  // Unchecking 1 specific member inside an auto-included group drops whole-group subscription
  // while keeping the remaining members selected in direct assignments!
  const afterSingleUncheck = toggleDraftAssets(draft, 'codex', [antDesign[0].id], false, assets)
  assert.equal(isGroupSubscribed(afterSingleUncheck, 'codex', gKey), false)
  const remaining = assignedIds(resolveDraft(afterSingleUncheck, assets), 'codex')
  assert.ok(!remaining.includes(antDesign[0].id))
  for (const kept of antDesign.slice(1)) assert.ok(remaining.includes(kept.id))
  assert.ok(remaining.includes(localAntDesign.id))

  // Group subscription metadata & UI render check
  const subTargets = [
    { ...baseProj, group_assignments: { codex: [gKey], claude: [gKey] } },
  ]
  const subMap = groupSubscriptions(subTargets)
  assert.equal(subMap.get(gKey).length, 1)
  assert.deepEqual(subMap.get(gKey)[0].tools, ['codex', 'claude'])
  assert.equal(describeGroupKey('local-group:研发套件', assets).title, '研发套件')

  const React = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const noop = () => {}
  const paths = allToolPaths({ codex: '/home/demo/.codex', claude: '/home/demo/.claude' })
  const subscribedTarget = {
    id: 'global',
    name: '全局',
    path: null,
    assignments: { codex: antDesign.map((a) => a.id) },
    direct_assignments: { codex: [] },
    group_assignments: { codex: [gKey] },
  }
  const ctx = {
    data: {
      root: '/hub', platform: 'Linux', targets: [subscribedTarget], assets: antDesign,
      homes: paths, defaults: paths, project_dirs: paths, default_project_dirs: paths,
      issues: [], plan: [], revision: 'r-sub',
    },
    go: noop, refresh: async () => {}, notify: noop, checked: new Set(), setChecked: noop, target: 'global',
  }
  const html = renderToStaticMarkup(
    React.createElement(HubContext.Provider, { value: ctx }, React.createElement(Assignments, { project: subscribedTarget })),
  )
  assert.ok(html.includes('已自动纳入'))
  assert.ok(html.includes('自动纳入分组（新增成员自动同步）'))
  const groupObj = groupResources(antDesign)[0]
  const pickerHtml = renderToStaticMarkup(
    React.createElement(
      HubContext.Provider,
      { value: ctx },
      React.createElement(AssignPicker, { ids: antDesign.map((a) => a.id), group: groupObj, close: noop }),
    ),
  )
  assert.ok(pickerHtml.includes('分配资源组 · ant-design/antd-skill'))
  assert.ok(pickerHtml.includes('已自动纳入'))
})

test('content status is independent of the local commit and still supports metadata-only alignment', () => {
  const same = { key: 'old-sha', status: 'same', sync_metadata: true }
  const change = { key: 'content', status: 'update' }
  const blocked = [{ key: 'absent', status: 'missing' }, { key: 'broken', status: 'conflict' }]
  const items = [same, change, ...blocked]
  assert.deepEqual(items.filter(canPull), [same, change])
  assert.equal(statusText({ items: [same], revision: 'new-sha' }), '内容一致')
  assert.equal(statusText({ items }), '1 项可更新 · 2 项需处理')
  const partial = comparedItems(items, new Set(['old-sha']))
  assert.equal(partial[0].sync_metadata, false)
  assert.equal(partial[1].status, 'update')
  assert.deepEqual(partial.slice(2), blocked)
  const done = comparedItems([same, change], new Set(['old-sha', 'content']))
  assert.equal(statusText({items:done}), '内容一致')
  assert.deepEqual(done.filter(canPull), [])
  assert.deepEqual(comparedItems([{key:'other',status:'new'}], new Set()), [])
})

test('one download per repo and ref keeps each channel, resource type and comparison result separate', () => {
  const demo = skill('first', 'first', antDesignRepo)
  const second = skill('second', 'second', { ...antDesignRepo, channel: 'team' })
  const third = skill('third', 'third', { ...antDesignRepo, ref: 'release', channel: 'release' })
  const agent = {...demo, kind:'subagent', id:'subagent/first'}
  const groups = upstreamGroups([demo, second, third, agent])
  assert.equal(groups.length, 4)
  const batch = releaseQueue(groups)
  assert.equal(batch.length, 3)
  assert.deepEqual(batch.find(items=>items.length===2).map(g=>g.source.channel).sort(), ['default','team'])
  assert.equal(batch.find(items=>items[0].source.kind==='subagent').length,1)
})

test('the unified library distinguishes local groups from tracked Skill and Subagent sources', () => {
  const local = skill('local-task', 'local-task', null, { group: '发布组' })
  const linked = skill('tracked-task', 'tracked-task', antDesignRepo)
  const agent = { ...linked, id: 'subagent/reviewer', kind: 'subagent', name: 'reviewer' }
  const detached = { ...local, id: 'skill/forked', name: 'forked', managed_source: linked.upstream }
  const entries = [linked, agent, local, detached]
  const match = (origin, filters = {}) =>
    results(entries, { ...defaults, origin, ...filters }, new Map(), []).map(a => a.id).sort()
  assert.deepEqual(match('本地'), ['skill/forked', 'skill/local-task'])
  assert.deepEqual(match('已关联'), ['skill/tracked-task', 'subagent/reviewer'])
  assert.deepEqual(match('已关联', { kind: 'subagent' }), ['subagent/reviewer'])
  assert.deepEqual(match('已关联', { query: '发布组' }), [])
  assert.deepEqual(match('', { query: '发布组' }), ['skill/forked', 'skill/local-task'])
  assert.deepEqual(match('本地', { upstream: repoKey(antDesignRepo) }), [])
  assert.equal(match('').length, 4)
})

test('ecosystem workbenches and offline ZIP migration views render cleanly with and without Git', () => {
  const React = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const noop = () => {}
  const baseWorkspace = {
    root: '/tmp/pure-local-hub',
    platform: 'macOS',
    homes: Object.fromEntries(tools.map((t) => [t, `/Users/demo/.${t}`])),
    defaults: Object.fromEntries(tools.map((t) => [t, `/Users/demo/.${t}`])),
    project_dirs: Object.fromEntries(tools.map((t) => [t, '.agents/skills'])),
    default_project_dirs: Object.fromEntries(tools.map((t) => [t, '.agents/skills'])),
    targets: [{ id: 'global', name: '全局', path: null, assignments: {} }],
    assets: [skill('demo', 'demo', null)],
    issues: [],
    plan: [],
    revision: 'rev-1',
  }
  const noGitCtx = {
    data: baseWorkspace,
    checked: new Set(),
    setChecked: noop,
    git: undefined,
    gitError: '当前目录尚未初始化为独立 Git 仓库',
    go: noop,
    target: '',
    refresh: async () => baseWorkspace,
    notify: noop,
  }

  const gitPageHtml = renderToStaticMarkup(
    React.createElement(HubContext.Provider, { value: noGitCtx }, React.createElement(GitPage)),
  )
  assert.ok(gitPageHtml.includes('离线迁移（导入 / 导出 .zip）'))
  assert.ok(gitPageHtml.includes('纯本地模式（支持 ZIP 离线迁移）'))
  assert.ok(gitPageHtml.includes('包含本机 MCP 密钥'))

  const promptsHtml = renderToStaticMarkup(
    React.createElement(HubContext.Provider, { value: noGitCtx }, React.createElement(PromptsPage)),
  )
  assert.ok(promptsHtml.includes('默认提示词'))

  const mcpHtml = renderToStaticMarkup(
    React.createElement(HubContext.Provider, { value: noGitCtx }, React.createElement(McpPage)),
  )
  assert.ok(mcpHtml.includes('MCP 管理'))

  const pluginsHtml = renderToStaticMarkup(
    React.createElement(HubContext.Provider, { value: noGitCtx }, React.createElement(PluginsPage)),
  )
  assert.ok(pluginsHtml.includes('Plugin 管理'))
})

test('global custom ordering reorders tools, skills, resource groups, and SSR workbenches consistently', () => {
  const React = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const noop = () => {}

  // 1. orderedTools, hiddenToolsSet, visibleTools & moveArrayItem
  const customOrder = {
    tools: ['agy', 'claude', 'gemini'],
    hidden_tools: ['workbuddy', 'omp', 'grok'],
    groups: ['local-group:核心组', 'github:earthtojake/text-to-cad'],
    assets: ['skill/z-last', 'skill/a-first'],
    mcp: ['context7', 'github'],
    plugins: ['team-kit'],
    customized: true,
  }
  const resolvedTools = orderedTools(customOrder)
  assert.equal(resolvedTools.length, 15)
  assert.deepEqual(resolvedTools.slice(0, 4), ['agy', 'claude', 'gemini', 'codex'])
  assert.equal(hiddenToolsSet(customOrder).size, 3)
  const visTools = visibleTools(customOrder)
  assert.equal(visTools.length, 12)
  assert.ok(!visTools.includes('workbuddy') && !visTools.includes('grok'))
  assert.deepEqual(moveArrayItem(['a', 'b', 'c', 'd'], 3, 0), ['d', 'a', 'b', 'c'])

  // 2. Custom asset sorting in results() & custom group sorting in groupResourcesBy()
  const s1 = skill('a-first', 'a-first', null, { group: '次要组' })
  const s2 = skill('z-last', 'z-last', null, { group: '核心组' })
  const orderedRes = results(
    [s1, s2],
    { ...defaults, sort: 'custom' },
    new Map(),
    [],
    customOrder.assets,
  )
  assert.deepEqual(
    orderedRes.map((x) => x.id),
    ['skill/z-last', 'skill/a-first'],
  )
  const orderedGroups = groupResourcesBy([s1, s2], 'source', new Map(), [], customOrder.groups)
  assert.deepEqual(
    orderedGroups.map((g) => g.key),
    ['local-group:核心组', 'local-group:次要组'],
  )

  // 3. SSR verification: Settings & Assignments render tools in global custom order (`Antigravity` before `Codex`)
  const ws = {
    root: '/tmp/ordered-hub',
    platform: 'macOS',
    homes: Object.fromEntries(tools.map((t) => [t, `/Users/demo/.${t}`])),
    defaults: Object.fromEntries(tools.map((t) => [t, `/Users/demo/.${t}`])),
    project_dirs: Object.fromEntries(tools.map((t) => [t, '.agents/skills'])),
    default_project_dirs: Object.fromEntries(tools.map((t) => [t, '.agents/skills'])),
    order: customOrder,
    targets: [{ id: 'global', name: '全局', path: null, assignments: {} }],
    assets: [s2, s1],
    issues: [],
    plan: [],
    revision: 'rev-order',
  }
  const ctx = {
    data: ws,
    checked: new Set(),
    setChecked: noop,
    git: undefined,
    gitError: '',
    go: noop,
    target: '',
    refresh: async () => ws,
    notify: noop,
  }
  const settingsHtml = renderToStaticMarkup(
    React.createElement(HubContext.Provider, { value: ctx }, React.createElement(Settings)),
  )
  assert.ok(settingsHtml.indexOf('Antigravity') < settingsHtml.indexOf('WorkBuddy'))

  const assignHtml = renderToStaticMarkup(
    React.createElement(
      HubContext.Provider,
      { value: ctx },
      React.createElement(Assignments, { project: ws.targets[0] }),
    ),
  )
  assert.ok(assignHtml.indexOf('value="agy"') < assignHtml.indexOf('value="codex"'))
  assert.ok(!assignHtml.includes('value="workbuddy"'))
  assert.ok(assignHtml.includes('工具管理 (已藏 3)'))
})

test('i18n supports all six locales with Arabic RTL, full dictionary parity, and SSR rendering', () => {
  const React = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const noop = () => {}

  // 1. Six supported locales, default zh, Arabic is RTL
  assert.deepEqual(
    LOCALES.map((l) => l.code),
    ['zh', 'en', 'fr', 'ru', 'es', 'ar'],
  )
  assert.equal(getLocale(), 'zh')
  assert.equal(localeMeta('zh').dir, 'ltr')
  assert.equal(localeMeta('en').dir, 'ltr')
  assert.equal(localeMeta('fr').dir, 'ltr')
  assert.equal(localeMeta('ru').dir, 'ltr')
  assert.equal(localeMeta('es').dir, 'ltr')
  assert.equal(localeMeta('ar').dir, 'rtl')

  // 2. Full key coverage, non-empty values, placeholder parity, and zero leftover CJK
  const cjkRe = /[\u4e00-\u9fff]/
  const phRe = /\{([a-zA-Z0-9_]+)\}/g
  const phs = (str) => [...new Set([...String(str).matchAll(phRe)].map((m) => m[1]))].sort().join(',')
  const enKeys = Object.keys(localeDictionaries.en)
  assert.ok(enKeys.length >= 1350)
  for (const code of ['en', 'fr', 'ru', 'es', 'ar']) {
    const dict = localeDictionaries[code]
    assert.equal(Object.keys(dict).length, enKeys.length, `key count mismatch for ${code}`)
    for (const key of enKeys) {
      assert.ok(Object.hasOwn(dict, key), `missing key in ${code}: ${key}`)
      const value = dict[key]
      assert.equal(typeof value, 'string')
      assert.ok(value.trim().length > 0, `empty translation in ${code}: ${key}`)
      assert.ok(!cjkRe.test(value), `leftover CJK in ${code} for "${key}": ${value}`)
      assert.equal(phs(value), phs(key), `placeholder mismatch in ${code} for "${key}": ${value}`)
    }
  }

  // 3. Runtime switching + interpolation + backend error translation + SSR across all 6 locales
  const ws = {
    root: '/tmp/i18n-hub',
    platform: 'macOS',
    homes: Object.fromEntries(tools.map((tool) => [tool, `/Users/demo/.${tool}`])),
    defaults: Object.fromEntries(tools.map((tool) => [tool, `/Users/demo/.${tool}`])),
    project_dirs: Object.fromEntries(tools.map((tool) => [tool, '.agents/skills'])),
    default_project_dirs: Object.fromEntries(tools.map((tool) => [tool, '.agents/skills'])),
    targets: [{ id: 'global', name: '全局', path: null, assignments: {} }],
    assets: [skill('demo', 'demo', null)],
    issues: [],
    plan: [],
    revision: 'rev-i18n',
  }
  const ctx = {
    data: ws,
    checked: new Set(),
    setChecked: noop,
    git: undefined,
    gitError: '当前目录尚未初始化为独立 Git 仓库',
    go: noop,
    target: '',
    refresh: async () => ws,
    notify: noop,
  }
  try {
    setLocale('en')
    assert.equal(t('默认提示词'), 'Default Prompts')
    assert.equal(t('已选 {count} 项', { count: 3 }), '3 selected')
    assert.equal(
      translateBackendText('当前目录尚未初始化为独立 Git 仓库'),
      localeDictionaries.en['当前目录尚未初始化为独立 Git 仓库'],
    )
    const expectedTitles = {
      en: 'Default Prompts',
      fr: localeDictionaries.fr['默认提示词'],
      ru: localeDictionaries.ru['默认提示词'],
      es: localeDictionaries.es['默认提示词'],
      ar: localeDictionaries.ar['默认提示词'],
    }
    for (const code of ['en', 'fr', 'ru', 'es', 'ar']) {
      setLocale(code)
      assert.equal(getLocale(), code)
      const promptsHtml = renderToStaticMarkup(
        React.createElement(HubContext.Provider, { value: ctx }, React.createElement(PromptsPage)),
      )
      assert.ok(promptsHtml.includes(expectedTitles[code]), `PromptsPage missing translated title for ${code}`)
      const gitHtml = renderToStaticMarkup(
        React.createElement(HubContext.Provider, { value: ctx }, React.createElement(GitPage)),
      )
      assert.ok(gitHtml.length > 0)
      const settingsHtml = renderToStaticMarkup(
        React.createElement(HubContext.Provider, { value: ctx }, React.createElement(Settings)),
      )
      assert.ok(
        settingsHtml.includes(t('{total} 个工具', { total: tools.length })),
        `SettingsPage missing translated tool count for ${code}`,
      )
      const mcpHtml = renderToStaticMarkup(
        React.createElement(HubContext.Provider, { value: ctx }, React.createElement(McpPage)),
      )
      assert.ok(mcpHtml.includes(localeDictionaries[code]['MCP 管理']))
      const pluginsHtml = renderToStaticMarkup(
        React.createElement(HubContext.Provider, { value: ctx }, React.createElement(PluginsPage)),
      )
      assert.ok(pluginsHtml.includes(localeDictionaries[code]['Plugin 管理']))
      const hooksHtml = renderToStaticMarkup(
        React.createElement(HubContext.Provider, { value: ctx }, React.createElement(HooksPage)),
      )
      assert.ok(hooksHtml.includes(localeDictionaries[code]['Hook 绑定']))
    }
  } finally {
    setLocale('zh')
  }
  assert.equal(getLocale(), 'zh')
  assert.equal(t('默认提示词'), '默认提示词')
})

test('PluginScanModal orders per-tool filter pills and candidates by user tool order, deduplicates quick selection, and renders across all 6 locales', () => {
  const React = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const noop = () => {}

  const customOrder = {
    tools: ['agy', 'claude', 'codex'],
    hidden_tools: ['workbuddy'],
    groups: [],
    assets: [],
    mcp: [],
    plugins: [],
    customized: true,
  }

  const codexCandidates = Array.from({ length: 25 }, (_, i) => {
    const idx = String(i + 1).padStart(2, '0')
    return {
      source_tool: 'codex',
      source_tool_name: 'Codex',
      path: `/Users/demo/.codex/plugins/cache/codex-plugin-${idx}`,
      name: i === 0 ? 'shared-kit' : `codex-plugin-${idx}`,
      suggested_slug: i === 0 ? 'shared-kit' : `codex-plugin-${idx}`,
      payload_kind: 'dir',
      format: 'codex',
      description: `Codex plugin ${idx}`,
      files: 3,
      already_managed: i < 3,
    }
  })

  const rawCandidates = [
    ...codexCandidates,
    {
      source_tool: null,
      source_tool_name: '自定义目录',
      path: '/Users/demo/ext/custom-helper',
      name: 'custom-helper',
      suggested_slug: 'custom-helper',
      payload_kind: 'dir',
      format: 'generic',
      description: 'External folder plugin',
      files: 2,
      already_managed: false,
    },
    {
      source_tool: 'workbuddy',
      source_tool_name: 'WorkBuddy',
      path: '/Users/demo/.workbuddy/plugins/wb-sync',
      name: 'wb-sync',
      suggested_slug: 'wb-sync',
      payload_kind: 'dir',
      format: 'generic',
      description: 'Hidden tool plugin',
      files: 1,
      already_managed: false,
    },
    {
      source_tool: 'claude',
      source_tool_name: 'Claude Code',
      path: '/Users/demo/.claude/plugins/claude-review',
      name: 'claude-review',
      suggested_slug: 'shared-kit',
      payload_kind: 'dir',
      format: 'claude',
      description: 'Claude plugin sharing slug',
      files: 4,
      already_managed: false,
    },
    {
      source_tool: 'agy',
      source_tool_name: 'Antigravity',
      path: '/Users/demo/.gemini/antigravity/plugins/agy-leader',
      name: 'agy-leader',
      suggested_slug: 'agy-leader',
      payload_kind: 'dir',
      format: 'agy',
      description: 'Antigravity leader plugin',
      files: 5,
      already_managed: false,
    },
  ]

  // 1. Source groups respect user tool order, include hidden tools with discovered plugins after visible tools, and place __custom__ last
  const groupsZh = buildPluginScanSourceGroups(rawCandidates, customOrder, t)
  assert.deepEqual(
    groupsZh.map((g) => `${g.key}:${g.label}:${g.count}`),
    [
      'agy:Antigravity:1',
      'claude:Claude Code:1',
      'codex:Codex:25',
      'workbuddy:WorkBuddy:1',
      '__custom__:自定义目录:1',
    ],
  )

  // 2. Candidate sorting surfaces user-prioritized tools first, then importable (!already_managed) before already_managed, then alphabetical
  const sorted = sortPluginCandidates(rawCandidates, customOrder)
  assert.equal(sorted[0].name, 'agy-leader')
  assert.equal(sorted[1].name, 'claude-review')
  const sortedCodex = sorted.filter((i) => i.source_tool === 'codex')
  assert.equal(sortedCodex.length, 25)
  assert.ok(sortedCodex.slice(0, 22).every((i) => !i.already_managed))
  assert.ok(sortedCodex.slice(22).every((i) => i.already_managed))
  assert.equal(sorted[sorted.length - 2].source_tool, 'workbuddy')
  assert.equal(sorted[sorted.length - 1].source_tool, null)

  // 3. Filter & quick selection deduplication
  const agyOnly = filterPluginCandidates(sorted, 'agy', '', t)
  assert.deepEqual(agyOnly.map((i) => i.name), ['agy-leader'])
  const onlyAgySelected = selectOnlyPluginCandidates(agyOnly)
  assert.deepEqual([...onlyAgySelected], ['/Users/demo/.gemini/antigravity/plugins/agy-leader'])

  // Colliding suggested_slug ('shared-kit') between claude-review and an importable codex duplicate is prevented
  const dupCodex = {
    ...codexCandidates[5],
    path: '/Users/demo/.codex/plugins/cache/shared-kit-dup',
    name: 'shared-kit-dup',
    suggested_slug: 'shared-kit',
    already_managed: false,
  }
  const withCollision = sortPluginCandidates([...sorted, dupCodex], customOrder)
  const selectedFromClaude = selectOnlyPluginCandidates(
    filterPluginCandidates(withCollision, 'claude', '', t),
  )
  assert.deepEqual([...selectedFromClaude], ['/Users/demo/.claude/plugins/claude-review'])
  const mergedWithCodex = addImportablePluginCandidates(
    withCollision,
    selectedFromClaude,
    filterPluginCandidates(withCollision, 'codex', '', t),
  )
  assert.ok(mergedWithCodex.has('/Users/demo/.claude/plugins/claude-review'))
  assert.ok(!mergedWithCodex.has('/Users/demo/.codex/plugins/cache/shared-kit-dup'))
  assert.equal(mergedWithCodex.size, 1 + 22)

  // Search filtering matches name, tool, or path
  assert.equal(filterPluginCandidates(sorted, 'all', 'antigravity', t).length, 1)
  assert.equal(filterPluginCandidates(sorted, 'all', 'non-existent-xyz', t).length, 0)

  // 4. SSR rendering across all 6 locales
  const ws = {
    root: '/tmp/plugin-scan-hub',
    platform: 'macOS',
    homes: Object.fromEntries(tools.map((tool) => [tool, `/Users/demo/.${tool}`])),
    defaults: Object.fromEntries(tools.map((tool) => [tool, `/Users/demo/.${tool}`])),
    project_dirs: Object.fromEntries(tools.map((tool) => [tool, '.agents/skills'])),
    default_project_dirs: Object.fromEntries(tools.map((tool) => [tool, '.agents/skills'])),
    order: customOrder,
    targets: [{ id: 'global', name: '全局', path: null, assignments: {} }],
    assets: [],
    issues: [],
    plan: [],
    revision: 'rev-plugin-scan',
  }
  const ctx = {
    data: ws,
    checked: new Set(),
    setChecked: noop,
    git: undefined,
    gitError: '',
    go: noop,
    target: '',
    refresh: async () => ws,
    notify: noop,
  }
  try {
    for (const code of ['zh', 'en', 'fr', 'ru', 'es', 'ar']) {
      setLocale(code)
      const html = renderToStaticMarkup(
        React.createElement(
          HubContext.Provider,
          { value: ctx },
          React.createElement(PluginScanModal, {
            targetId: 'global',
            close: noop,
            onImported: async () => {},
            initialItems: rawCandidates,
          }),
        ),
      )
      assert.ok(html.includes(t('全部 ({count})', { count: 29 })))
      assert.ok(html.includes('Antigravity (1)'))
      assert.ok(html.includes('Claude Code (1)'))
      assert.ok(html.includes('Codex (25)'))
      assert.ok(html.includes('WorkBuddy (1)'))
      assert.ok(html.includes(`${t('自定义目录')} (1)`))
      assert.ok(html.indexOf('Antigravity (1)') < html.indexOf('Codex (25)'))
      assert.ok(html.indexOf('agy-leader') < html.indexOf('codex-plugin-04'))
      assert.ok(html.includes(t('仅选当前列表')))
      assert.ok(html.includes(t('全选可导入')))
      assert.ok(html.includes(t('清空所选')))
    }
  } finally {
    setLocale('zh')
  }
})

test('project skill directory resolution partitions 11 shared .agents/skills tools from 4 independent tools and renders bound vs unbound projects cleanly', () => {
  const React = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const noop = () => {}

  const sharedTools = [
    'codex',
    'gemini',
    'opencode',
    'openclaw',
    'hermes',
    'pi',
    'minimax',
    'kimi',
    'deepseek',
    'agy',
    'copilot',
  ]
  const independentToolDirs = {
    claude: '.claude/skills',
    grok: '.grok/skills',
    omp: '.omp/skills',
    workbuddy: '.codebuddy/skills',
  }
  const independentTools = Object.keys(independentToolDirs)

  // 1. Exact 15-tool partition: 11 shared (.agents/skills) + 4 independent
  assert.equal(tools.length, 15)
  assert.equal(sharedTools.length, 11)
  assert.equal(independentTools.length, 4)
  assert.deepEqual([...sharedTools, ...independentTools].sort(), [...tools].sort())
  assert.equal(new Set(Object.values(independentToolDirs)).size, 4)

  const projectDirs = allToolPaths({
    ...Object.fromEntries(sharedTools.map((tool) => [tool, '.agents/skills'])),
    ...independentToolDirs,
  })

  for (const platform of ['macOS', 'Linux', 'Windows']) {
    for (const tool of sharedTools) {
      assert.equal(effectivePath('', projectDirs[tool]), '.agents/skills')
      const expectedPeers = tools.filter((other) => other !== tool && sharedTools.includes(other))
      assert.equal(expectedPeers.length, 10)
      assert.deepEqual(
        sharedDirectory(projectDirs, tool, platform),
        expectedPeers,
        `sharedDirectory mismatch for ${tool} on ${platform}`,
      )
    }
    for (const [tool, expectedDir] of Object.entries(independentToolDirs)) {
      assert.equal(projectDirs[tool], expectedDir)
      assert.notEqual(projectDirs[tool], '.agents/skills')
      assert.deepEqual(
        sharedDirectory(projectDirs, tool, platform),
        [],
        `independent tool ${tool} should not share directory on ${platform}`,
      )
    }
  }

  // Windows path separator & case normalization edge check across all 15 tools
  const winDirs = allToolPaths({ ...projectDirs, codex: '.AGENTS\\skills\\' })
  assert.equal(sharedDirectory(winDirs, 'codex', 'Windows').length, 10)
  for (const tool of independentTools) {
    assert.deepEqual(sharedDirectory(winDirs, tool, 'Windows'), [])
  }

  // 2. Projects & AssignPicker SSR rendering for bound vs unbound (path: null) project targets
  const demoSkill = antDesign[0]
  const homes = allToolPaths(Object.fromEntries(tools.map((tool) => [tool, `/Users/demo/.${tool}`])))
  const globalTarget = {
    id: 'global',
    name: '全局',
    path: null,
    assignments: { codex: [demoSkill.id], claude: [] },
  }
  const boundProject = {
    id: 'bound-proj',
    name: 'BoundProject',
    path: '/workspace/bound-proj',
    assignments: { codex: [demoSkill.id], claude: [demoSkill.id] },
  }
  const unboundProject = {
    id: 'unbound-proj',
    name: 'UnboundProject',
    path: null,
    assignments: { codex: [demoSkill.id], claude: [] },
  }
  const planRows = [
    {
      key: 'global:codex:skill/ant-design',
      action: 'keep',
      asset_id: demoSkill.id,
      name: demoSkill.name,
      target_id: 'global',
      target_name: '全局',
      tool: 'codex',
      tools: ['codex'],
      source: '/hub/library/skill/ant-design',
      destination: '/Users/demo/.codex/skills/ant-design',
      reason: '已链接',
    },
    {
      key: 'bound-proj:shared:skill/ant-design',
      action: 'keep',
      asset_id: demoSkill.id,
      name: demoSkill.name,
      target_id: 'bound-proj',
      target_name: 'BoundProject',
      tool: 'codex',
      tools: sharedTools,
      source: '/hub/library/skill/ant-design',
      destination: '/workspace/bound-proj/.agents/skills/ant-design',
      reason: '共享目录',
    },
    {
      key: 'bound-proj:claude:skill/ant-design',
      action: 'keep',
      asset_id: demoSkill.id,
      name: demoSkill.name,
      target_id: 'bound-proj',
      target_name: 'BoundProject',
      tool: 'claude',
      tools: ['claude'],
      source: '/hub/library/skill/ant-design',
      destination: '/workspace/bound-proj/.claude/skills/ant-design',
      reason: '独立目录',
    },
    {
      key: 'unbound-proj:shared:skill/ant-design',
      action: 'unbound',
      asset_id: demoSkill.id,
      name: demoSkill.name,
      target_id: 'unbound-proj',
      target_name: 'UnboundProject',
      tool: 'codex',
      tools: sharedTools,
      source: '/hub/library/skill/ant-design',
      destination: '',
      reason: '本机尚未绑定项目路径',
    },
  ]

  const makeCtx = (
    targetId,
    targetList = [globalTarget, boundProject, unboundProject],
    extraCtx = {},
    assetList = [demoSkill],
  ) => ({
    data: {
      root: '/hub',
      platform: 'macOS',
      targets: targetList,
      assets: assetList,
      homes,
      defaults: homes,
      project_dirs: projectDirs,
      default_project_dirs: projectDirs,
      issues: [],
      plan: planRows,
      revision: 'rev-proj-dirs',
    },
    go: noop,
    refresh: async () => {},
    notify: noop,
    checked: new Set(),
    setChecked: noop,
    target: targetId,
    ...extraCtx,
  })

  // Projects overview: bound project renders path + directories, unbound project renders 待绑定 state
  const overviewHtml = renderToStaticMarkup(
    React.createElement(HubContext.Provider, { value: makeCtx('') }, React.createElement(Projects)),
  )
  assert.ok(overviewHtml.includes('BoundProject'))
  assert.ok(overviewHtml.includes('/workspace/bound-proj'))
  assert.ok(overviewHtml.includes('.agents/skills'))
  assert.ok(overviewHtml.includes('.claude/skills'))
  assert.ok(overviewHtml.includes('UnboundProject'))
  assert.match(overviewHtml, /未绑定目录|待绑定/)

  // Projects detail for bound vs unbound project
  const boundDetailHtml = renderToStaticMarkup(
    React.createElement(
      HubContext.Provider,
      { value: makeCtx('bound-proj') },
      React.createElement(Projects),
    ),
  )
  assert.ok(boundDetailHtml.includes('BoundProject'))
  assert.ok(boundDetailHtml.includes('/workspace/bound-proj'))
  assert.ok(!boundDetailHtml.includes('未绑定目录'))

  const unboundDetailHtml = renderToStaticMarkup(
    React.createElement(
      HubContext.Provider,
      { value: makeCtx('unbound-proj') },
      React.createElement(Projects),
    ),
  )
  assert.ok(unboundDetailHtml.includes('UnboundProject'))
  assert.ok(unboundDetailHtml.includes('未绑定目录'))

  // AssignPicker: renders 待绑定 badge for unbound project target (path: null), and omits it when all projects are bound
  const pickerWithUnboundHtml = renderToStaticMarkup(
    React.createElement(
      HubContext.Provider,
      { value: makeCtx('') },
      React.createElement(AssignPicker, { ids: [demoSkill.id], close: noop }),
    ),
  )
  assert.ok(pickerWithUnboundHtml.includes('BoundProject'))
  assert.ok(pickerWithUnboundHtml.includes('UnboundProject'))
  assert.ok(pickerWithUnboundHtml.includes('待绑定'))
  assert.ok(pickerWithUnboundHtml.includes('.agents/skills'))

  const pickerBoundOnlyHtml = renderToStaticMarkup(
    React.createElement(
      HubContext.Provider,
      { value: makeCtx('', [globalTarget, boundProject]) },
      React.createElement(AssignPicker, { ids: [demoSkill.id], close: noop }),
    ),
  )
  assert.ok(pickerBoundOnlyHtml.includes('BoundProject'))
  assert.ok(!pickerBoundOnlyHtml.includes('<small>待绑定</small>'))

  // 3. AssignPicker with preferredTool: 'claude' across all 6 locales renders .claude/skills and zero non-zh CJK in hint
  const cjkRe = /[\u4e00-\u9fff]/
  try {
    for (const code of ['zh', 'en', 'fr', 'ru', 'es', 'ar']) {
      setLocale(code)
      const claudePickerHtml = renderToStaticMarkup(
        React.createElement(
          HubContext.Provider,
          { value: makeCtx('', [globalTarget, boundProject], { preferredTool: 'claude' }) },
          React.createElement(AssignPicker, { ids: [demoSkill.id], close: noop }),
        ),
      )
      assert.ok(
        claudePickerHtml.includes('.claude/skills'),
        `missing .claude/skills for locale ${code}`,
      )
      const hintMatches = [
        ...claudePickerHtml.matchAll(/<small class="picker-shared-dir-note">([^<]+)<\/small>/g),
      ].map((m) => m[1])
      assert.ok(hintMatches.length > 0, `missing .picker-shared-dir-note for locale ${code}`)
      if (code === 'zh') {
        assert.ok(claudePickerHtml.includes('项目内写入 .claude/skills（仅 Claude Code）'))
      } else {
        for (const hint of hintMatches) {
          assert.ok(!cjkRe.test(hint), `leftover CJK in ${code} .picker-shared-dir-note: ${hint}`)
        }
      }
    }
  } finally {
    setLocale('zh')
  }

  // 4. Subagent-only AssignPicker selection does not inherit shared .agents/skills peer status across tools
  const demoSubagent = {
    ...demoSkill,
    id: 'subagent/demo',
    kind: 'subagent',
    slug: 'demo',
    name: 'demo',
  }
  const subagentGlobal = {
    id: 'global',
    name: '全局',
    path: null,
    assignments: { codex: [], agy: [], claude: [] },
  }
  const subagentBoundProject = {
    id: 'subagent-proj',
    name: 'SubagentProj',
    path: '/workspace/subagent-proj',
    assignments: { codex: ['subagent/demo'], agy: [], claude: [] },
  }
  const agySubagentPickerHtml = renderToStaticMarkup(
    React.createElement(
      HubContext.Provider,
      {
        value: makeCtx(
          '',
          [subagentGlobal, subagentBoundProject],
          { preferredTool: 'agy' },
          [demoSkill, demoSubagent],
        ),
      },
      React.createElement(AssignPicker, { ids: ['subagent/demo'], close: noop }),
    ),
  )
  assert.ok(agySubagentPickerHtml.includes('.agents/plugins/localskillhub-agents/agents'))
  assert.ok(agySubagentPickerHtml.includes('0 / 1 项'))
  assert.ok(!agySubagentPickerHtml.includes('1 / 1 项'))
  assert.match(
    agySubagentPickerHtml,
    /<input type="checkbox" aria-label="Antigravity · 分配至SubagentProj"\/>0 \/ 1 项/,
  )
})
