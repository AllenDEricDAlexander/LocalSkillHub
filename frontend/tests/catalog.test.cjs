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
        '--noEmitOnError',
        '--outDir',
        directory,
        'src/catalog.ts',
        'src/api.ts',
      ],
      { cwd: frontend, stdio: 'inherit' },
    )
    return require(join(directory, 'catalog.js'))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const { defaults, assignments, repoKey, upstreamOptions, results, toggleVisible } = loadCatalog()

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
