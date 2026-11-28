import type { EngineInterface, Register } from 'claude-code'

import { announce, MODES, registerBand, type Mode } from './display'

// kind -> item name -> detail (a version, a tool count)
type Snapshot = Record<string, Record<string, string>>

// Bump when Snapshot's shape changes: an older stored value is then ignored, not misread.
const STORE_KEY = 'snapshot-4'
// MCP servers connect after session.start; listing earlier reports them as removed.
// The reading waits until last session's servers are all back, at most SETTLE_MS.
const SETTLE_MS = 15_000
const POLL_MS = 1_000
const COMMAND = 'setup-watch'
const USAGE = 'Usage: /setup-watch (status and last report), /setup-watch own on|off, /setup-watch show log|band|toast'

function commandNames(snapshot: Snapshot): Set<string> {
  return new Set(
    Object.entries(snapshot)
      .filter(([kind]) => kind.endsWith(' commands'))
      .flatMap(([, names]) => Object.keys(names)),
  )
}

export function diff(before: Snapshot, after: Snapshot): string[] {
  const lines: string[] = []
  // A plugin command shadowing a builtin one of the same name (/diff) is listed under either kind
  // from session to session, so a command name present on both sides only moved.
  const afterCommands = commandNames(after)
  const moved = new Set([...commandNames(before)].filter((name) => afterCommands.has(name)))
  for (const kind of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const old = before[kind] ?? {}
    const now = after[kind] ?? {}
    const isMove = (name: string) => kind.endsWith(' commands') && moved.has(name)
    const added = Object.keys(now).filter((name) => !(name in old) && !isMove(name))
    const removed = Object.keys(old).filter((name) => !(name in now) && !isMove(name))
    const changed = Object.keys(now)
      .filter((name) => name in old && old[name] !== now[name])
      .map((name) => `${name} ${old[name]} -> ${now[name]}`)
    if (added.length > 0) lines.push(`+ ${kind}: ${added.join(', ')}`)
    if (removed.length > 0) lines.push(`- ${kind}: ${removed.join(', ')}`)
    if (changed.length > 0) lines.push(`~ ${kind}: ${changed.join(', ')}`)
  }
  return lines
}

// Kinds that only change when you act: your own ~/.claude skills and the MCP servers you added.
const OWN_KINDS = ['user commands', 'MCP servers (yours)']

// Drops what you changed yourself, so the report shows only what changed under you.
export function withoutOwn(before: Snapshot, after: Snapshot): [Snapshot, Snapshot] {
  const oldPlugins = before.plugins ?? {}
  const newPlugins = after.plugins ?? {}
  // Plugins you installed or uninstalled; version bumps of the rest are auto-updates and stay.
  const touched = [...Object.keys(oldPlugins), ...Object.keys(newPlugins)].filter(
    (id) => !(id in oldPlugins) || !(id in newPlugins),
  )
  const touchedNames = new Set(touched.map((id) => id.split('@')[0]))
  const strip = (snapshot: Snapshot): Snapshot => {
    const kept: Snapshot = {}
    for (const [kind, names] of Object.entries(snapshot)) {
      if (OWN_KINDS.includes(kind)) continue
      kept[kind] = Object.fromEntries(
        Object.entries(names).filter(([name, detail]) =>
          kind === 'plugins' ? !touched.includes(name) : !(kind === 'plugin commands' && touchedNames.has(detail)),
        ),
      )
    }
    return kept
  }
  return [strip(before), strip(after)]
}

function add(items: Snapshot, kind: string, name: string, detail: string) {
  items[kind] ??= {}
  items[kind][name] = detail
}

// skill name -> publisher (`Anthropic`, or the source claude.ai reports)
async function readSyncedSkills($: EngineInterface): Promise<Map<string, string>> {
  const skills = new Map<string, string>()
  const syncedDir = `${await $.env.get('HOME')}/.claude/skills/synced`
  if (!(await $.fs.exists(syncedDir))) return skills
  for (const entry of await $.fs.list(syncedDir)) {
    const manifestPath = `${syncedDir}/${entry.name}/manifest.json`
    if (entry.kind !== 'dir' || !(await $.fs.exists(manifestPath))) continue
    const manifest = JSON.parse(await $.fs.read(manifestPath))
    for (const skill of manifest.skills ?? []) {
      const source = String(skill.source ?? 'unknown')
      skills.set(skill.name, source.startsWith('anthropic') ? 'Anthropic' : source)
    }
  }
  return skills
}

async function snapshot($: EngineInterface): Promise<Snapshot> {
  const items: Snapshot = {}
  add(items, 'Claude Code', 'version', (await $.session.version()).version)

  const { exitCode, stdout } = await $.process.run(['claude', 'plugin', 'list', '--json'])
  if (exitCode === 0) {
    for (const plugin of JSON.parse(stdout)) {
      add(items, 'plugins', plugin.id, plugin.enabled ? plugin.version : `${plugin.version} (disabled)`)
    }
  }

  const syncedSkills = await readSyncedSkills($)
  for (const command of await $.command.list()) {
    // claude.ai syncs skills into ~/.claude/skills/synced, and the API labels them `user` like your own.
    const publisher = command.source === 'user' ? syncedSkills.get(command.name) : undefined
    if (publisher !== undefined) add(items, `skills synced from claude.ai (${publisher})`, command.name, '')
    else add(items, `${command.source} commands`, command.name, command.plugin ?? '')
  }

  for (const tool of await $.tool.list()) {
    if (tool.mcp) {
      const server = tool.name.split('__')[1]
      const kind = server.startsWith('plugin_')
        ? 'MCP servers (from plugins)'
        : server.startsWith('claude_ai_')
          ? 'MCP servers (claude.ai connectors)'
          : 'MCP servers (yours)'
      add(items, kind, server, String(Number(items[kind]?.[server] ?? 0) + 1))
    } else add(items, 'builtin tools', tool.name, '')
  }

  return items
}

export function mcpServersIn(snapshot: Snapshot): string[] {
  return Object.entries(snapshot)
    .filter(([kind]) => kind.startsWith('MCP servers'))
    .flatMap(([, servers]) => Object.keys(servers))
}

// shortcut: a server you removed since last session makes this wait the full SETTLE_MS once.
async function waitForMcpServers($: EngineInterface, expected: string[]) {
  for (let waited = 0; waited < SETTLE_MS; waited += POLL_MS) {
    const connected = new Set((await $.tool.list()).filter((tool) => tool.mcp).map((tool) => tool.name.split('__')[1]))
    if (expected.length > 0 && expected.every((server) => connected.has(server))) return
    await $.clock.sleep(POLL_MS)
  }
}

// Size of what gets added to a setup: skills, MCP servers (every tool's full schema, loaded or not), agents,
// commands. The total is their sum, so it is the most the setup can cost, not what the context holds now.
// The system prompt, built-in tools and memory files are left out: they shift every session (cwd, date,
// your own notes) and would print a line when nothing was added. `Messages` is left out too.
type Tokens = { total: number; items: Record<string, number> }

const TOKENS_KEY = 'tokens-2'

async function readTokens($: EngineInterface): Promise<Tokens> {
  const breakdown = (await $.session.usage({ breakdown: 'summary' })).context.breakdown
  const items: Record<string, number> = {}
  let total = 0
  const addItem = (name: string, tokens: number) => {
    items[name] = (items[name] ?? 0) + tokens
    total += tokens
  }
  if (breakdown === undefined) return { total, items }
  for (const skill of breakdown.skills?.skillFrontmatter ?? [])
    addItem(`skill ${skill.name}${skill.pluginName ? ` (${skill.pluginName})` : ''}`, skill.tokens)
  // Counted whether loaded or not: isLoaded flips when a deferred tool gets searched for or used, not when setup changes.
  for (const tool of breakdown.mcpTools) addItem(`MCP ${tool.serverName}`, tool.tokens)
  for (const agent of breakdown.agents) addItem(`agent ${agent.agentType}`, agent.tokens)
  if (breakdown.slashCommands) addItem('command list', breakdown.slashCommands.tokens)
  return { total, items }
}

const formatTokens = (count: number) => count.toLocaleString('en-US')
const signed = (count: number) => `${count > 0 ? '+' : ''}${formatTokens(count)}`

export function tokenLine(before: Tokens | undefined, after: Tokens): string {
  if (before === undefined) return ''
  const delta = after.total - before.total
  const names = new Set([...Object.keys(before.items), ...Object.keys(after.items)])
  const sources = [...names]
    .map((name) => [name, (after.items[name] ?? 0) - (before.items[name] ?? 0)] as const)
    .filter(([, change]) => change !== 0)
    .sort((first, second) => Math.abs(second[1]) - Math.abs(first[1]))
    .slice(0, 5)
    .map(([name, change]) => `${name} ${signed(change)}`)
  // Equal totals with shifted items is the same cost counted under another label.
  if (delta === 0) return ''
  const header = `setup size ${formatTokens(before.total)} -> ${formatTokens(after.total)} tokens (${signed(delta)});`
  return `${header}\nfrom: ${sources.join(', ')}`
}

const TRACK_OWN_KEY = 'track-own'

async function isTrackingOwn($: EngineInterface): Promise<boolean> {
  return (await $.store.get(TRACK_OWN_KEY)) === true
}

const DISPLAY_KEY = 'display'
const LAST_LINE_KEY = 'last-line'

async function displayMode($: EngineInterface): Promise<Mode> {
  const stored = await $.store.get(DISPLAY_KEY)
  return MODES.includes(stored as Mode) ? (stored as Mode) : 'log'
}

export const register: Register = on => {
  registerBand(on)
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: COMMAND,
      description: 'Show what changed in your setup, or turn tracking of your own changes on or off',
      argumentHint: 'own on|off | show log|band|toast',
    })
    $.clock.after(POLL_MS, async () => {
      // The desktop app brings its own MCP servers, so each host keeps its own readings.
      const host = (await $.env.get('CLAUDE_CODE_ENTRYPOINT')) ?? 'cli'
      const storeKey = `${STORE_KEY} ${host}`
      const tokensKey = `${TOKENS_KEY} ${host}`
      const previous = (await $.store.get(storeKey)) as Snapshot | undefined
      await waitForMcpServers($, previous === undefined ? [] : mcpServersIn(previous))
      const current = await snapshot($)
      await $.store.set(storeKey, current)

      // Token cost leads the log row; the name-level changes stay in /setup-watch.
      const tokens = await readTokens($)
      const previousTokens = (await $.store.get(tokensKey)) as Tokens | undefined
      await $.store.set(tokensKey, tokens)
      const line = tokenLine(previousTokens, tokens)
      // Only when a change was registered: tokenLine is '' otherwise.
      if (line !== '') {
        await $.store.set(LAST_LINE_KEY, line)
        await announce($, await displayMode($), line)
      }

      if (previous === undefined) return
      // Filtered at report time, so turning the option on or off never shows false changes.
      const changes = (await isTrackingOwn($)) ? diff(previous, current) : diff(...withoutOwn(previous, current))
      await $.store.set('last-report', changes)
    })

    return next(e)
  })

  on('command.run', { command: COMMAND }, async ($, e) => {
    const [subcommand, value] = e.args.trim().split(/\s+/)
    if (subcommand === 'own' && (value === 'on' || value === 'off')) {
      await $.store.set(TRACK_OWN_KEY, value === 'on')
      return { text: `Tracking your own changes is now ${value}. It applies from the next session's report.` }
    }
    if (subcommand === 'show' && MODES.includes(value as Mode)) {
      await $.store.set(DISPLAY_KEY, value)
      // Preview with the last line so a mode can be judged without a new change; only on this explicit command.
      const lastLine = (await $.store.get(LAST_LINE_KEY)) as string | undefined
      if (lastLine !== undefined) await announce($, value as Mode, lastLine)
      return { text: `Token line now shows as ${value}.` }
    }
    if (subcommand !== undefined && subcommand !== '') return { text: USAGE }

    const report = ((await $.store.get('last-report')) as string[] | undefined) ?? []
    const lines = [
      `Tracking your own changes: ${(await isTrackingOwn($)) ? 'on' : 'off'}`,
      report.length > 0 ? 'Changed at the start of this session:' : 'Nothing changed at the start of this session.',
      ...report,
      USAGE,
    ]
    return { text: lines.join('\n') }
  })
}
