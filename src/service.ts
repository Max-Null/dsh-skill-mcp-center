/**
 * `SkillMcpService` — the process-local composition of skill and MCP
 * management. Skills are read straight off disk (host-level skill-filesystem
 * is disabled in web-app — presets own discovery — so `ctx.skills` has no
 * global layer to list); MCP servers are the `mcp-client` loader entries,
 * managed hot through `ctx.loader` and observed through a feature-detected
 * `ctx.mcpStatus` seam with a derived fallback.
 */
import { Service, type Context, type FiberState } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-tools'
import { existsSync, type Dirent } from 'node:fs'
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseSkillFrontmatter, setDisableModelInvocation } from './frontmatter.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The skill/MCP center engine (provided by this package's host half). */
    skillMcp: SkillMcpService
  }
}

/** Runtime mirror of cordis FiberState (a cross-package const enum). */
const FIBER_PHASE: Record<FiberState, string | null> = {
  0: 'pending',
  1: 'loading',
  2: 'active',
  3: 'failed',
  4: null,
  5: 'unloading',
}

/** One skill as the Settings surface exposes it. */
export interface SkillView {
  name: string
  description: string
  source: string
  provider: string
  modelInvocable: boolean
  userInvocable: boolean
  /** Always true — user-level skills are disk-backed and toggleable. */
  writable: boolean
  /** Absolute SKILL.md path (the toggle target; opaque to the client display). */
  path: string
  /** False when the panel disabled this skill; a runtime placeholder shadows the real definition. */
  enabled: boolean
}

/** Plugin configuration for the skill/MCP engine. */
export interface SkillConfig {
  /** Additional read-only official/bundled skill roots (e.g. the harness repo's own `.agents/skills`). */
  officialSkillDirs?: string[]
}

/** One MCP server as the Settings surface exposes it. */
export interface McpServer {
  id: string
  serverName: string
  transport: 'stdio' | 'streamable-http'
  command?: string
  args?: string[]
  cwd?: string
  url?: string
  headers?: Record<string, string>
  disabled: boolean
  /**
   * True when the switch was changed during this run. Lets the panel say
   * "reverted on restart" only where that is true — an entry disabled in
   * `cordis.patch.yml` stays disabled across restarts and must not be
   * labelled as session-only.
   */
  sessionToggled: boolean
  /**
   * True when the panel owns this entry's persistent disable — the literal
   * `disabled: true` sits in a top-level `- id:` override block, which is the
   * only shape this service writes and therefore the only one it can lift.
   * Distinct from `pinnedInPatch`: an entry disabled by hand inside an
   * `insert` child has that field, but lifting it is the user's edit to make.
   */
  permanentDisabled: boolean
  /**
   * True when any layer the running tree loads pins the literal
   * `disabled: true` — top-level override or `insert` child. Says the disable
   * survives a restart; whether the panel may lift it is `permanentDisabled`.
   */
  pinnedInPatch: boolean
  /** True for an entry created from the panel during this run — it is in no patch file yet. */
  createdThisRun: boolean
  fiberPhase: string | null
}

/** One tool a server contributes, as the management surface lists it. */
export interface McpToolView {
  name: string
  description: string
}

/** Runtime status of one MCP server (sidebar polling). */
export interface McpServerStatus {
  serverName: string
  fiberPhase: string | null
  toolCount: number
  /**
   * The tools themselves. A bare count says nothing about what the server
   * actually offers, so the surface lists names and descriptions too
   * (2026-09-14 用户：MCP 的 tools 信息太少了，最好有名称和介绍）。
   * Names come from `tools.getAll()`, projected to name/description.
   */
  tools: McpToolView[]
  connected: boolean
  statusSource: 'seam' | 'derived'
}

/** Client-supplied MCP server config, normalized to the mcp-client shape. */
export interface McpConfig {
  serverName: string
  transport: 'stdio' | 'streamable-http'
  command?: string
  args?: string[]
  cwd?: string
  url?: string
  headers?: Record<string, string>
}

/** Normalize a client MCP config into the full mcp-client config (defaults filled). */
function fullMcpConfig(input: McpConfig): Record<string, unknown> {
  if (input.transport === 'stdio') {
    return {
      transport: 'stdio',
      serverName: input.serverName,
      command: input.command ?? '',
      args: input.args ?? [],
      env: {},
      cwd: input.cwd ?? '',
      toolCallTimeoutMs: 60_000,
      failOnStartupError: false,
    }
  }
  return {
    transport: 'streamable-http',
    serverName: input.serverName,
    url: input.url ?? '',
    headers: input.headers ?? {},
    toolCallTimeoutMs: 60_000,
    failOnStartupError: false,
  }
}

/** User-level skill roots (host-level filesystem discovery is preset-owned in web). */
const SKILL_ROOTS: readonly { path: string; source: string }[] = [
  { path: join(homedir(), '.dsh', 'skills'), source: 'user-dsh' },
  { path: join(homedir(), '.agents', 'skills'), source: 'user-agents' },
]

/**
 * This package's own `node_modules` directory — the tree every loaded plugin
 * was resolved from.
 *
 * Derived from the module URL instead of assuming
 * `$DSH_HOME/profiles/<p>/node_modules`: the profile layout and even the
 * directory name vary, while this module is always inside that tree.
 * @returns the node_modules path, or null when the module is not under one.
 */
function ownNodeModules(): string | null {
  const here = fileURLToPath(import.meta.url)
  const marker = `${sep}node_modules${sep}`
  const at = here.lastIndexOf(marker)
  return at < 0 ? null : here.slice(0, at + marker.length - 1)
}

/**
 * Absolute SKILL.md path for one root entry, or null when the entry is neither
 * a directory nor a Markdown file.
 *
 * `readdir`'s Dirent reports lstat semantics: a Windows directory junction —
 * and equally a POSIX symlink to a directory — is `isDirectory() === false`
 * with `isSymbolicLink() === true`, so the Dirent alone cannot tell a linked
 * directory from a plain file. Only entries the Dirent leaves open reach the
 * `stat` probe, which follows the link to its target type and so keeps the
 * common true-directory case at zero extra syscalls. A broken link fails that
 * probe (ENOENT) and yields null rather than a path nothing can read.
 * @param root - directory being scanned.
 * @param entry - one `readdir(root, { withFileTypes: true })` entry.
 * @returns the SKILL.md path this entry names, or null when it names no skill.
 */
async function skillPathFor(root: string, entry: Dirent): Promise<string | null> {
  const full = join(root, entry.name)
  let isDirectory = entry.isDirectory()
  if (!isDirectory && !entry.isFile()) {
    try {
      isDirectory = (await stat(full)).isDirectory()
    } catch {
      return null // broken link: the target is gone
    }
  }
  if (isDirectory) return join(full, 'SKILL.md')
  return entry.name.endsWith('.md') ? full : null
}

/**
 * Scan one root for SKILL.md entries and parse their frontmatter.
 * @param root - directory to scan; a missing root yields no skills.
 * @param source - discovery source label recorded on every skill found.
 * @param writable - whether the surface may rewrite these SKILL.md files.
 * @param provider - provider label recorded on every skill found.
 * @returns the skills this root contributes, in directory order.
 */
export async function scanSkillRoot(root: string, source: string, writable = true, provider = 'filesystem'): Promise<SkillView[]> {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return [] // root absent
  }
  const skills: SkillView[] = []
  for (const entry of entries) {
    const skillPath = await skillPathFor(root, entry)
    if (skillPath === null) continue
    let text
    try {
      text = await readFile(skillPath, 'utf8')
    } catch {
      continue
    }
    const fm = parseSkillFrontmatter(text)
    if (fm === null) continue
    skills.push({
      name: fm.name,
      description: fm.description,
      source,
      provider,
      modelInvocable: fm.modelInvocable,
      userInvocable: true,
      writable,
      path: skillPath,
      enabled: true,
    })
  }
  return skills
}

/** The loader-entry fields plugin skill discovery reads. */
export interface SkillRootEntry {
  readonly options: { readonly id: string; readonly name: string }
  /** Absent while the entry is disabled, incompatible, or still loading. */
  readonly fiber?: { readonly config: unknown } | undefined
}

/**
 * Skill roots contributed by loaded plugin packages.
 *
 * Two declarations reach such a directory, and both are needed:
 *
 * - the entry's module specifier, i.e. `<node_modules>/<pkg>/skills` — how
 *   `@max-null/dsh-skills` and `@max-null/dsh-plugin-center` ship theirs;
 * - the entry's own `bundledSkillDir` config — the only way to see a plugin
 *   that mounts the official `@deepseek-ai/dsh-skill-filesystem` under an id
 *   of its own. `dsh-plugin-zhihu-search` is the live sample: it registers
 *   `name: '@deepseek-ai/dsh-skill-filesystem'`, and its `skills/` sits in a
 *   different `node_modules` tree than this plugin's.
 *
 * `bundledSkillDir` is read from the **fiber**, never from
 * `entry.options.config`. A patch may compute the value with a `!!js`
 * expression, and the Loader keeps that expression as a `{ __jsExpr }` node
 * in the stored options while handing the owning fiber the evaluated copy —
 * it interpolates on the `internal/config` waterfall and writes the raw node
 * back on `internal/update` specifically so file write-back preserves the
 * `!!js` form. The stored value is therefore an expression node rather than a
 * path, and reading it can only miss.
 *
 * Only **loaded** entries are probed, so this costs a couple of existence
 * checks per plugin instead of a scan of the whole `node_modules` tree.
 * @param entries - loaded loader entries.
 * @param nodeModules - this package's own `node_modules` tree, or null.
 * @returns the skill roots that exist, deduplicated, in entry order.
 */
export function pluginSkillRoots(
  entries: Iterable<SkillRootEntry>,
  nodeModules: string | null,
): { dir: string; label: string }[] {
  const out: { dir: string; label: string }[] = []
  const seen = new Set<string>()
  const add = (dir: string, label: string): void => {
    if (seen.has(dir) || !existsSync(dir)) return
    seen.add(dir)
    out.push({ dir, label })
  }
  for (const entry of entries) {
    const name = entry.options.name
    if (nodeModules !== null && name !== '' && !name.startsWith('.') && !name.startsWith('/')) {
      add(join(nodeModules, ...name.split('/'), 'skills'), `plugin:${name}`)
    }
    const config = entry.fiber?.config
    const declared = typeof config === 'object' && config !== null && 'bundledSkillDir' in config
      ? (config as { bundledSkillDir?: unknown }).bundledSkillDir
      : undefined
    if (typeof declared === 'string') add(declared, `plugin:${entry.options.id}`)
  }
  return out
}

/**
 * Skill roots a deletion may target: the user-level roots plus the given
 * workspace's, and nothing else.
 *
 * Deliberately narrower than the set `readSkill` accepts: plugin packages and
 * the official bundled roots stay read-only by contract, so they are not
 * candidates even though the surface lists them.
 * @param cwd - session workspace, when the caller has one.
 * @returns the roots a deletion may target.
 */
function deletableRoots(cwd?: string): string[] {
  const roots = SKILL_ROOTS.map(root => root.path)
  if (cwd !== undefined && cwd !== '') {
    roots.push(join(cwd, '.agents', 'skills'), join(cwd, '.dsh', 'skills'))
  }
  return roots
}

/**
 * Resolve the entry one deletion removes, or reject the request.
 *
 * `path` is a SKILL.md path as `listSkills` reported it. A bundle
 * (`<root>/<name>/SKILL.md`) is removed as its directory; a flat file
 * (`<root>/<name>.md`) as itself.
 *
 * The entry must be a **direct child** of one of `roots`. Direct-child
 * placement, rather than a prefix check, is what keeps this from being aimed
 * at a root itself, at a nested reference file inside a skill, or at anything
 * under a plugin package — those roots are not in the list to begin with.
 * @param path - candidate SKILL.md path.
 * @param roots - roots a deletion may target.
 * @returns the absolute entry to remove.
 * @throws {Error} `skill-not-found` when the path is not a skill entry sitting directly under an allowed root.
 */
export function deleteTargetOf(path: string, roots: readonly string[]): string {
  const entry = basename(path) === 'SKILL.md' ? dirname(path) : path
  if (!roots.some(root => dirname(entry) === root)) throw new Error('skill-not-found')
  return entry
}

export class SkillMcpService extends Service {
  static inject = ['loader', 'tools']

  private readonly officialSkillDirs: readonly string[]

  /** Ids toggled by the panel during this run (in-memory only, by design: the host does not persist it). */
  private readonly sessionToggled = new Set<string>()

  /**
   * Ids created from the panel during this run. `createMcpServer` only touches
   * the in-memory tree, so such an entry is in no patch file: it vanishes on
   * restart and no patch layer can pin it. Tracked to refuse a persistent
   * disable with the real reason instead of "not in any writable patch".
   */
  private readonly createdThisRun = new Set<string>()

  /** Skill names the panel disabled; runtime placeholders shadow the real definitions. */
  private readonly skillsDisabled = new Set<string>()

  /** Live disposers for those shadow registrations, keyed by skill name. */
  private readonly shadowDisposers = new Map<string, () => void>()

  /** Set once the disabled list has been read from disk and replayed. */
  private shadowsLoaded = false

  constructor(ctx: Context, config: SkillConfig = {}) {
    super(ctx, 'skillMcp')
    this.officialSkillDirs = config.officialSkillDirs ?? []
  }

  /**
   * Skill roots that live **inside loaded plugin packages**.
   *
   * The host-level skill filesystem is disabled in web-app (presets own
   * discovery), so a plugin that ships skills — `@max-null/dsh-skills` and
   * `@max-null/dsh-plugin-center` both do — keeps them on disk inside its own
   * package, where no user-level root can see them. Without this the
   * management surface showed 17 user skills while 8 plugin skills were loaded
   * and in effect (2026-09-14 用户报「skill 生效但不展示」).
   */
  private pluginSkillDirs(): { dir: string; label: string }[] {
    return pluginSkillRoots(this.ctx.loader.entries(), ownNodeModules())
  }

  /**
   * User-level skills, project-level skills for the given workspace, skills
   * bundled inside loaded plugin packages, and any configured official roots.
   */
  async listSkills(cwd?: string): Promise<SkillView[]> {
    await this.loadDisabledSkills()
    const skills: SkillView[] = []
    for (const root of SKILL_ROOTS) {
      skills.push(...await scanSkillRoot(root.path, root.source))
    }
    if (cwd !== undefined && cwd !== '') {
      skills.push(...await scanSkillRoot(join(cwd, '.agents', 'skills'), 'project-agents'))
      skills.push(...await scanSkillRoot(join(cwd, '.dsh', 'skills'), 'project-dsh'))
    }
    for (const plugin of this.pluginSkillDirs()) {
      skills.push(...await scanSkillRoot(plugin.dir, plugin.label, false, 'plugin'))
    }
    for (const dir of this.officialSkillDirs) {
      skills.push(...await scanSkillRoot(dir, 'bundled', false, 'dsh-official'))
    }
    skills.push(...await this.runtimeOnlySkills(skills))
    return skills.map(skill => ({
      ...skill,
      // 只有「清单里有 + 占位注册成功」才算真禁用：同名冲突会让 register 抛错，那时不能谎报禁用。
      enabled: !(this.skillsDisabled.has(skill.name) && this.shadowDisposers.has(skill.name)),
    }))
  }

  /**
   * 补上「运行时注册」的 skill：`ctx.skills.register()` 注册的条目没有 SKILL.md，
   * 磁盘扫描（本项目的主要取数方式）看不到它们——dsh-jubensha 的 DM 手册、office、
   * genui 都属于这一类。用户因此报了「面板少了很多 skill」。
   *
   * skills 服务是**可选**的：web-app 宿主把它关掉（presets 拥有发现，没有全局层可列），
   * 所以这里 feature-detect，拿不到就原样返回空，不改变既有行为。
   * 这些条目没有可写的 SKILL.md，标成 `writable: false`——开关对它们没有意义。
   */
  private async runtimeOnlySkills(diskBacked: readonly SkillView[]): Promise<SkillView[]> {
    const skills = this.ctx.get('skills')
    if (skills === undefined) return []
    let catalog: Awaited<ReturnType<typeof skills.list>>
    try {
      catalog = await skills.list()
    } catch {
      // 目录服务不可用不该让整个面板失败——磁盘那部分仍然有价值。
      return []
    }
    const known = new Set(diskBacked.map(skill => skill.name))
    const extra: SkillView[] = []
    for (const entry of catalog) {
      if (known.has(entry.name)) continue
      extra.push({
        name: entry.name,
        description: entry.description,
        source: 'runtime',
        provider: entry.provider,
        modelInvocable: entry.invocation.modelInvocable,
        userInvocable: entry.invocation.userInvocable,
        writable: false,
        path: '',
        enabled: true,
      })
    }
    return extra
  }

  /** Flip one disk-backed skill's model invocation by rewriting its SKILL.md frontmatter. */
  async toggleSkill(path: string): Promise<SkillView> {
    let text
    try {
      text = await readFile(path, 'utf8')
    } catch {
      throw new Error('skill-not-found')
    }
    const fm = parseSkillFrontmatter(text)
    if (fm === null) throw new Error('skill-not-found')
    // Currently model-invocable → disable.
    await writeFile(path, setDisableModelInvocation(text, fm.modelInvocable), 'utf8')
    return {
      name: fm.name,
      description: fm.description,
      source: 'user',
      provider: 'filesystem',
      modelInvocable: !fm.modelInvocable,
      userInvocable: true,
      writable: true,
      path,
      enabled: true,
    }
  }

  /**
   * Read one skill's SKILL.md raw text for display. Paths must live under a
   * known skill root — a plain path join against the same roots `listSkills`
   * scans, so the RPC cannot be used to read arbitrary files.
   */
  async readSkill(path: string, cwd?: string): Promise<string> {
    const roots = [...SKILL_ROOTS.map(root => root.path)]
    if (cwd !== undefined && cwd !== '') {
      roots.push(join(cwd, '.agents', 'skills'), join(cwd, '.dsh', 'skills'))
    }
    for (const plugin of this.pluginSkillDirs()) roots.push(plugin.dir)
    roots.push(...this.officialSkillDirs)
    // Segment-boundary prefix check: a sibling directory like `skills-notes`
    // must not satisfy a `skills` root. join(root, '') normalizes to root.
    if (!roots.some(root => path === root || path.startsWith(`${root}${sep}`))) throw new Error('skill-not-found')
    let text
    try {
      text = await readFile(path, 'utf8')
    } catch {
      throw new Error('skill-not-found')
    }
    return text
  }

  /**
   * Delete one user-level or project-level skill.
   *
   * The entry is **moved**, not unlinked: a mistaken deletion lands in
   * `<home>/.dsh/.skill-trash/` and stays recoverable, and the destination is
   * returned so the surface can tell the user where it went. Plugin packages
   * and the official bundled roots are not candidates — see
   * {@link deletableRoots}.
   * @param path - absolute SKILL.md path, as `listSkills` reported it.
   * @param cwd - session workspace, when the caller has one.
   * @returns the trash path the skill was moved to.
   * @throws {Error} `skill-not-found` when the path is not deletable; `skill-delete-failed` when the move fails.
   */
  async deleteSkill(path: string, cwd?: string): Promise<{ trashPath: string }> {
    const entry = deleteTargetOf(path, deletableRoots(cwd))
    const trashRoot = join(homedir(), '.dsh', '.skill-trash')
    const trashPath = join(trashRoot, `${Date.now()}-${basename(entry)}`)
    try {
      await mkdir(trashRoot, { recursive: true })
      try {
        await rename(entry, trashPath)
      } catch (error) {
        // Renaming across volumes fails with EXDEV; copy then remove instead.
        if ((error as { code?: string }).code !== 'EXDEV') throw error
        await cp(entry, trashPath, { recursive: true })
        await rm(entry, { recursive: true, force: true })
      }
    } catch {
      throw new Error('skill-delete-failed')
    }
    return { trashPath }
  }

  /** Every `mcp-client` loader entry as a server card. */
  async listMcpServers(): Promise<McpServer[]> {
    const servers: McpServer[] = []
    const pinned = await this.patchDisableState()
    for (const entry of this.ctx.loader.entries()) {
      // The official bridge's specifier is the package name, not its internal
      // plugin `name` ('mcp-client'); one entry = one MCP server.
      if (entry.options.name !== '@deepseek-ai/dsh-mcp-client') continue
      // `!!js` 表达式在 options.config 里保留为 { __jsExpr } 节点，求值结果在 fiber.config 上
      // （与本仓库 pluginSkillRoots 同一个坑）。照 options 读会把表达式当值：
      // command 渲染成 [object Object]、args 变成一串 JSON 转义。fiber 缺失时退回 options。
      const evaluated = entry.fiber?.config as Partial<McpConfig> | undefined
      const cfg = evaluated ?? (entry.options.config as Partial<McpConfig> | undefined)
      const text = (value: unknown): string | undefined =>
        typeof value === 'string' ? value : value === undefined ? undefined : JSON.stringify(value)
      servers.push({
        id: entry.id,
        serverName: cfg?.serverName ?? entry.id,
        transport: cfg?.transport === 'streamable-http' ? 'streamable-http' : 'stdio',
        command: text(cfg?.command),
        args: cfg?.args?.map(arg => text(arg) ?? ''),
        cwd: text(cfg?.cwd),
        url: text(cfg?.url),
        headers: cfg?.headers,
        disabled: entry.disabled,
        sessionToggled: this.sessionToggled.has(entry.id),
        permanentDisabled: this.entryIdCandidates(entry.id).some(candidate => pinned.get(candidate)?.panelOwned === true),
        pinnedInPatch: this.entryIdCandidates(entry.id).some(candidate => pinned.get(candidate)?.pinned === true),
        createdThisRun: this.createdThisRun.has(entry.id),
        fiberPhase: entry.fiber === undefined ? null : FIBER_PHASE[entry.fiber.state],
      })
    }
    return servers
  }

  /**
   * Add one mcp-client entry — hot-connects (create → init) in the in-memory
   * tree. Not persisted: the host's Loader root tree writes are no-ops, so the
   * entry disappears on restart and lands in no patch file.
   */
  async createMcpServer(config: McpConfig): Promise<{ id: string }> {
    const id = `mcp-${config.serverName}`
    // loader.create's runtime ensureId honors an explicit id (cordis.yml rows
    // all carry one), but its d.ts Omit<EntryOptions,'id'> hides that — assert.
    await this.ctx.loader.create({ id, name: '@deepseek-ai/dsh-mcp-client', config: fullMcpConfig(config) } as never)
    this.createdThisRun.add(id)
    return { id }
  }

  /** Rewrite one server's config — hot-updates the running fiber. */
  async updateMcpServer(id: string, config: McpConfig): Promise<void> {
    await this.ctx.loader.update(id, { config: fullMcpConfig(config) })
  }

  /** Remove one server — disconnects and unregisters its tools. */
  async removeMcpServer(id: string): Promise<void> {
    await this.ctx.loader.remove(id)
    this.createdThisRun.delete(id)
    this.sessionToggled.delete(id)
  }

  /** Enable/disable one server without deleting its config. The host does not persist this. */
  async setMcpServerEnabled(id: string, enabled: boolean): Promise<void> {
    await this.ctx.loader.update(id, { disabled: enabled ? null : true })
    // 记「本次运行改过」：Loader 根树的 write 是 no-op（loader lib/index.js 的 `write() {}`），
    // 所以这里改的只是内存态；面板据此显示“重启后恢复”，而不是假装它是持久设置。
    this.sessionToggled.add(id)
  }

  /**
   * The home patch layer: `$DSH_HOME/cordis.patch.yml`. It is applied after
   * every bundle layer and after the current profile's own layer, so an
   * id-targeted entry here wins over all of them — and it is outside the tree
   * `profile-seed` rewrites, unlike a profile's patch file.
   */
  private homePatchFile(): string {
    return join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'cordis.patch.yml')
  }

  /** The running profile's patch file, when the host is a `dsh`-launched profile. */
  private profilePatchFile(): string | null {
    const provided = this.ctx.get('profileContext') as { patchPath?: unknown } | undefined
    return typeof provided?.patchPath === 'string' ? provided.patchPath : null
  }

  /**
   * The id a patch file stores for a runtime id. The root Include's id is
   * `include`, so a file row `- id: rea-mcp` is the runtime entry
   * `include:rea-mcp` (`EntryTree.sep` is `:`); nesting adds one segment each.
   * Returns every prefix-stripped form, exact id first.
   */
  private entryIdCandidates(id: string): string[] {
    const candidates = [id]
    let rest = id
    while (rest.includes(':')) {
      rest = rest.slice(rest.indexOf(':') + 1)
      if (rest !== '') candidates.push(rest)
    }
    return candidates
  }

  /** The innermost bare id — what a file row would say if it exists at all. */
  private bareEntryId(id: string): string {
    return this.entryIdCandidates(id).at(-1) ?? id
  }

  /** The file's own spelling of `id`, preferring a candidate the file actually contains. */
  private fileIdFor(lines: string[], id: string): string {
    for (const candidate of this.entryIdCandidates(id))
      if (this.locateIdBlocks(lines, candidate).length > 0) return candidate
    return this.bareEntryId(id)
  }

  /**
   * Every `- id: <id>` row in a patch file, at any nesting depth, with its
   * block bounds and the line of its `disabled:` field. A block ends at the
   * next sibling row or at the first line dedented past it. Trailing blank
   * lines are excluded so a removal does not eat the file's spacing.
   */
  private locateIdBlocks(
    lines: string[],
    id: string,
  ): Array<{ start: number, end: number, indent: number, disabledAt: number }> {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const head = new RegExp(`^(\\s*)-\\s*id:\\s*['"]?${escaped}['"]?\\s*(?:#.*)?$`)
    const blocks: Array<{ start: number, end: number, indent: number, disabledAt: number }> = []
    for (let start = 0; start < lines.length; start += 1) {
      const line = lines[start]
      if (line === undefined) continue
      const match = head.exec(line)
      if (match === null) continue
      const indent = (match[1] ?? '').length
      let end = start + 1
      while (end < lines.length) {
        const text = lines[end] ?? ''
        if (text.trim() !== '') {
          const own = text.length - text.trimStart().length
          if (own < indent || (own === indent && text.trimStart().startsWith('- '))) break
        }
        end += 1
      }
      let last = end
      while (last > start + 1 && (lines[last - 1] ?? '').trim() === '') last -= 1
      let disabledAt = -1
      for (let k = start + 1; k < last; k += 1)
        if (/^\s*disabled:\s*\S/.test(lines[k] ?? '')) { disabledAt = k; break }
      blocks.push({ start, end: last, indent, disabledAt })
    }
    return blocks
  }

  /**
   * The literal truth value a block pins on `disabled`, or `undefined` when it
   * pins nothing decidable. `!!js` expressions are evaluated by the Loader at
   * mount time and cannot be read statically — a real patch layer uses one as a
   * safety switch, so guessing here would mislabel it.
   */
  private literalDisabled(lines: string[], block: { disabledAt: number }): boolean | undefined {
    if (block.disabledAt < 0) return undefined
    const line = lines[block.disabledAt] ?? ''
    if (/^\s*disabled:\s*true\s*(?:#.*)?$/.test(line)) return true
    if (/^\s*disabled:\s*false\s*(?:#.*)?$/.test(line)) return false
    return undefined
  }

  /**
   * Per bare id, what the loaded patch layers say about `disabled`: the last
   * decidable pin wins (later layers win, and within a file the last matching
   * block wins — `applyEntryPatches` overwrites `entryMap` in that order), plus
   * whether the panel may lift that pin.
   *
   * Only a top-level `- id:` block in the **home layer** is panel-owned, because
   * that is the one file `setMcpPermanentDisabled` writes. A top-level block in
   * the current profile is still a persistent disable, but lifting it is the
   * user's edit: reporting it as panel-owned would offer a button that silently
   * does nothing, since the lift only looks in the home file.
   *
   * Other profiles' files are deliberately excluded: the runtime never reads
   * them, so reporting their state here would mark entries this tree has enabled.
   */
  private async patchDisableState(): Promise<Map<string, { pinned: boolean, panelOwned: boolean }>> {
    const homeFile = this.homePatchFile()
    const files = [this.profilePatchFile(), homeFile]
    const state = new Map<string, { pinned: boolean, panelOwned: boolean }>()
    for (const file of files) {
      if (file === null) continue
      const panelWritable = file === homeFile
      const text = await readFile(file, 'utf8').catch(() => null)
      if (text === null) continue
      const lines = text.split(/\r?\n/)
      const rows = /^\s*-\s*id:\s*['"]?([A-Za-z0-9_.:\-]+)['"]?\s*(?:#.*)?$/
      for (let i = 0; i < lines.length; i += 1) {
        const found = rows.exec(lines[i] ?? '')?.[1]
        if (found === undefined) continue
        const blocks = this.locateIdBlocks(lines, found)
        // 只认能定值的块：`!!js` 表达式在加载期求值，静态读不出来。
        let decided: { value: boolean, indent: number } | undefined
        for (const block of blocks) {
          const value = this.literalDisabled(lines, block)
          if (value !== undefined) decided = { value, indent: block.indent }
        }
        if (decided === undefined) continue
        state.set(found, {
          pinned: decided.value,
          panelOwned: panelWritable && decided.value && decided.indent === 0,
        })
      }
    }
    return state
  }

  /**
   * Pin or lift the literal `disabled: true` for one entry in the home patch
   * layer, then apply the same state to the running tree.
   *
   * 面板的开关只能改内存树（宿主把 Loader 根树的 write 做成空实现），所以
   * 「重启后仍然关」必须落在一个会被加载的 patch 文件里。写 home 层而不是
   * 当前 profile：它排在所有层之后（later wins），且不受 `profile-seed` 改写。
   *
   * 只追加/删除顶格的 `- id:` 覆盖块，从不改动 `insert` 子条目里的任何字段——
   * 真机上的 `disabled:` 是 `!!js` 条件表达式，就地改写会毁掉那次求值。
   *
   * @param id - runtime entry id; `include:` prefixes are stripped for the file.
   * @param disabled - target state.
   * @returns the file written, the applied state, and whether the file changed.
   * @throws `mcp-permanent-created-this-run` when the entry exists only in this
   * run (created from the panel, so no patch layer can pin it), and
   * `mcp-permanent-no-entry` when the tree has no such entry.
   */
  async setMcpPermanentDisabled(
    id: string,
    disabled: boolean,
  ): Promise<{ file: string, disabled: boolean, changed: boolean }> {
    if (disabled && this.createdThisRun.has(id)) throw new Error('mcp-permanent-created-this-run')
    // Checking the tree first keeps a bogus id from writing an ownerless
    // override that the next boot would warn about.
    let known = false
    for (const entry of this.ctx.loader.entries()) if (entry.id === id) { known = true; break }
    if (!known) throw new Error('mcp-permanent-no-entry')
    const file = this.homePatchFile()
    const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    const eol = text !== null && text.includes('\r\n') ? '\r\n' : '\n'
    const lines = text === null ? [] : text.split(/\r?\n/)
    const fileId = this.fileIdFor(lines, id)
    // 写入目标只认顶格覆盖块；`insert` 子条目留给它自己的写法（含 `!!js`）。
    const target = this.locateIdBlocks(lines, fileId).filter(block => block.indent === 0).at(-1)
    let changed = true

    if (disabled) {
      if (target === undefined) {
        let tail = lines.length
        while (tail > 0 && (lines[tail - 1] ?? '').trim() === '') tail -= 1
        lines.splice(tail, 0, `- id: ${fileId}`, '  disabled: true')
      } else if (target.disabledAt < 0) {
        lines.splice(target.start + 1, 0, '  disabled: true')
      } else if (this.literalDisabled(lines, target) === true) {
        changed = false
      } else {
        lines[target.disabledAt] = '  disabled: true'
      }
    } else if (target === undefined || target.disabledAt < 0) {
      changed = false
    } else {
      lines.splice(target.disabledAt, 1)
      // 覆盖块只剩 `- id:` 一行时整块删掉——孤儿覆盖没有意义。
      let body = false
      for (let k = target.start + 1; k < target.end - 1; k += 1)
        if ((lines[k] ?? '').trim() !== '') { body = true; break }
      if (!body) lines.splice(target.start, target.end - 1 - target.start)
    }

    if (changed) {
      const temp = `${file}.${process.pid}.${Date.now()}`
      // 新建的文件以换行收尾；已有文件保持它原本的结尾，字节保真优先。
      const body = text === null && lines.length > 0 ? `${lines.join(eol)}${eol}` : lines.join(eol)
      try {
        await mkdir(dirname(file), { recursive: true })
        await writeFile(temp, body, 'utf8')
        await rename(temp, file)
      } catch (error) {
        await rm(temp, { force: true }).catch(() => {})
        throw error
      }
    }
    await this.ctx.loader.update(id, { disabled: disabled ? true : null })
    // 已不再是「本次运行改过」——重启后它仍是这个状态。
    this.sessionToggled.delete(id)
    return { file, disabled, changed }
  }

  /** 技能禁用清单的落盘位置：跟在 DSH_HOME 下，隔离实例各自一份。 */
  private disabledFile(): string {
    const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
    return join(home, 'skill-mcp-center', 'disabled-skills.json')
  }

  /**
   * 读回落盘的禁用清单并重放遮蔽。为什么要自己存：registry 不提供「查看被遮蔽定义」的
   * API（`The registry still exposes no API to inspect shadowed definitions`），
   * 不落盘的话重启即失忆，面板开关就成了一次性的。
   */
  private async loadDisabledSkills(): Promise<void> {
    if (!this.shadowsLoaded) {
      this.shadowsLoaded = true
      try {
        const raw = JSON.parse(await readFile(this.disabledFile(), 'utf8')) as { names?: unknown }
        if (Array.isArray(raw.names)) {
          for (const name of raw.names) if (typeof name === 'string') this.skillsDisabled.add(name)
        }
      } catch {
        // 文件不存在 / 损坏 = 没有禁用项。读失败不该让整个面板打不开。
      }
    }
    // 每次调用都补齐缺失的占位：skills 服务可能晚于本插件就绪，只重放一次会永久失效。
    for (const name of this.skillsDisabled) this.applyShadow(name)
  }

  private async persistDisabledSkills(): Promise<void> {
    const file = this.disabledFile()
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, `${JSON.stringify({ names: [...this.skillsDisabled].sort() }, null, 2)}\n`, 'utf8')
  }

  /**
   * 停用一条技能：注册同名占位——runtime rank（250）赢过包内 provider（≈550）与 bundled（600），
   * 两个 invocation 都为 false，于是模型和人都调不到它，但它仍在 catalog 里、可被面板列出。
   * 这是包内技能**唯一**可逆的停用方式：改名 / 移目录 / 断链对安装内容都不生效。
   */
  private applyShadow(name: string): void {
    if (this.shadowDisposers.has(name)) return
    const skills = this.ctx.get('skills')
    if (skills === undefined) return
    try {
      this.shadowDisposers.set(name, skills.register({
        name,
        description: 'Disabled in the Skill & MCP panel.',
        source: 'runtime',
        content: '',
        invocation: { modelInvocable: false, userInvocable: false },
      }))
    } catch {
      // 名字不合法、或该名字的占位已存在：跳过。面板仍按清单显示禁用态，
      // 调用方可从 listSkills 的实际 invocation 看出遮蔽没成功。
    }
  }

  private removeShadow(name: string): void {
    const dispose = this.shadowDisposers.get(name)
    if (dispose === undefined) return
    this.shadowDisposers.delete(name)
    dispose()
  }

  /** 启用/停用一条技能。停用走占位遮蔽、启用调 disposer——不写 SKILL.md、不重启。 */
  async setSkillEnabled(name: string, enabled: boolean): Promise<void> {
    await this.loadDisabledSkills()
    if (enabled) {
      this.skillsDisabled.delete(name)
      this.removeShadow(name)
    } else {
      this.skillsDisabled.add(name)
      this.applyShadow(name)
    }
    await this.persistDisabledSkills()
  }

  /** Runtime status per server: upstream `mcpStatus` seam when present, else derived. */
  async mcpStatus(): Promise<McpServerStatus[]> {
    const servers = await this.listMcpServers()
    // Tool identity always comes from the mounted tool table — `getAll()`
    // exposes name/description to the surface, and 0.3.0 removed the old
    // `schemas()` whitelist (see upgrade handover 2026-12-14).
    // The seam, when present, only refines the count and connection facts.
    const toolDefs = this.ctx.tools.getAll()
    const toolsOf = (serverName: string): McpToolView[] => {
      const prefix = `mcp__${serverName}__`
      return toolDefs
        .filter(s => s.name.startsWith(prefix))
        .map(s => ({ name: s.name, description: s.description ?? '' }))
    }
    const seam = (this.ctx as Context).get(
      'mcpStatus',
    ) as { list(): { serverName: string; phase: string; toolCount: number }[] } | undefined
    if (seam !== undefined) {
      const byName = new Map(seam.list().map(s => [s.serverName, s]))
      return servers.map(s => {
        const st = byName.get(s.serverName)
        const tools = toolsOf(s.serverName)
        return {
          serverName: s.serverName,
          fiberPhase: s.fiberPhase,
          toolCount: st?.toolCount ?? tools.length,
          tools,
          connected: st?.phase === 'connected',
          statusSource: 'seam',
        }
      })
    }
    return servers.map(s => {
      const tools = toolsOf(s.serverName)
      return {
        serverName: s.serverName,
        fiberPhase: s.fiberPhase,
        toolCount: tools.length,
        tools,
        connected: !s.disabled && s.fiberPhase === 'active' && tools.length > 0,
        statusSource: 'derived',
      }
    })
  }
}

export default SkillMcpService
