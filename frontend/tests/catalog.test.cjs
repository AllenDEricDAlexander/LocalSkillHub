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
        'src/catalog.ts',
        'src/api.ts',
        'src/usageStats.ts',
        'src/assignmentModel.ts',
        'src/toolPaths.ts',
        'src/Assignments.tsx',
        'src/Management.tsx',
      ],
      { cwd: frontend, stdio: 'inherit' },
    )
    return {
      ...require(join(directory, 'catalog.js')),
      ...require(join(directory, 'usageStats.js')),
      ...require(join(directory, 'api.js')),
      ...require(join(directory, 'assignmentModel.js')),
      ...require(join(directory, 'toolPaths.js')),
      ...require(join(directory, 'Assignments.js')),
      ...require(join(directory, 'Management.js')),
      ...require(join(directory, 'state.js')),
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const {
  defaults,
  assignments,
  repoKey,
  upstreamOptions,
  results,
  toggleVisible,
  usageSummary,
  trendBuckets,
  tools,
  toolNames,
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
  globalResourcePath,
  allToolPaths,
  sharedDirectory,
  effectivePath,
  Assignments,
  AssignPicker,
  Settings,
  Plan,
  HubContext,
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
  const stats = usageSummary(assets, daily, usageFilters, today)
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
  const select = (filters) => usageSummary(assets, daily, { ...usageFilters, ...filters }, today)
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

test('all fifteen tools preserve legacy assignments and expose Codable subagents only to Codex', () => {
  assert.deepEqual(tools, ['codex', 'claude', 'gemini', 'grok', 'opencode', 'openclaw', 'hermes', 'pi', 'minimax', 'kimi', 'deepseek', 'agy', 'omp', 'copilot', 'workbuddy'])
  assert.deepEqual(usageTools, ['codex', 'claude'])
  const old = { codex: ['skill/demo'], claude: [] }
  const normalized = normalizeAssignment(old)
  assert.equal(Object.keys(normalized).length, tools.length)
  assert.deepEqual(assignedIds(normalized, 'codex'), ['skill/demo'])
  assert.deepEqual(assignedIds(old, 'workbuddy'), [])
  assert.deepEqual(tools.filter((tool) => supportsKind(tool, 'subagent')), ['codex'])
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
  assert.equal((global.match(/type="checkbox"/g) || []).length, 3)
  const picker = render(AssignPicker, { ids: [skill.id], close: noop })
  assert.equal((picker.match(/type="checkbox"/g) || []).length, 1)
  for (const key of tools) assert.ok(picker.includes('value="' + key + '"'), 'bulk tool ' + key)
  const subagentOnly = render(AssignPicker, { ids: [subagent.id], close: noop })
  assert.ok(subagentOnly.includes('value="codex"'))
  assert.ok(!subagentOnly.includes('value="claude"') && !subagentOnly.includes('value="workbuddy"'))
  const settings = render(Settings)
  assert.ok(settings.includes('15 个工具'))
  for (const name of Object.values(toolNames)) assert.ok(settings.includes(name), 'settings tool ' + name)
  assert.ok(settings.includes('项目目录与 Gemini CLI 共用'))
  assert.ok(settings.includes('待配置'))
  const plan = render(Plan)
  assert.ok(plan.includes('Codex、Gemini CLI'))
  assert.ok(plan.includes('value="gemini"'))
  assert.equal((plan.match(/class="plan-row"/g) || []).length, 1)
})
