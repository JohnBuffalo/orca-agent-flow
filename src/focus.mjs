// Which terminal is focused?
//
// The host API exposes terminals but not their visual layout. The Orca CLI can
// include tab/pane topology, and `root.activeTabId` is the tab the person is
// looking at. The command is read-only; every failure degrades to "unknown".

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { normalizePath } from './core.mjs'

let cache = { at: 0, key: '', handle: null }

export function orcaCliCandidates() {
  const names = process.platform === 'win32' ? ['orca.exe', 'orca'] : ['orca']
  const directories = []
  if (process.env.ORCA_CLI) return [process.env.ORCA_CLI]

  if (process.resourcesPath) directories.push(path.join(process.resourcesPath, 'bin'))
  if (process.execPath) {
    const exeDir = path.dirname(process.execPath)
    directories.push(path.join(exeDir, 'resources', 'bin'))
    directories.push(path.join(exeDir, '..', 'Resources', 'bin'))
    directories.push(path.join(exeDir, '..', 'resources', 'bin'))
  }
  if (process.env.LOCALAPPDATA) {
    directories.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin'))
  }
  if (process.platform === 'darwin') {
    directories.push('/Applications/Orca.app/Contents/Resources/bin')
  }

  const candidates = []
  for (const directory of directories) {
    for (const name of names) candidates.push(path.join(directory, name))
  }
  candidates.push(...names)
  return [...new Set(candidates)]
}

export function resolveOrcaCli() {
  for (const candidate of orcaCliCandidates()) {
    if (!candidate.includes(path.sep)) return candidate
    try {
      if (fs.existsSync(candidate)) return candidate
    } catch {
      // ignore
    }
  }
  return process.platform === 'win32' ? 'orca.exe' : 'orca'
}

function walkPanes(node, visit) {
  if (!node || typeof node !== 'object') return
  visit(node)
  for (const key of ['children', 'panes', 'first', 'second', 'left', 'right', 'top', 'bottom']) {
    const value = node[key]
    if (Array.isArray(value)) {
      for (const child of value) walkPanes(child, visit)
    } else if (value && typeof value === 'object') {
      walkPanes(value, visit)
    }
  }
}

function findPaneByLeaf(node, leafId) {
  if (!leafId) return null
  let found = null
  walkPanes(node, (pane) => {
    if (found || !pane.handle) return
    if (pane.leafId === leafId || pane.id === leafId) found = pane
  })
  return found
}

function findActivePane(node) {
  let found = null
  walkPanes(node, (pane) => {
    if (found || !pane.handle || pane.active !== true) return
    found = pane
  })
  return found
}

export function activeTerminalFromLayouts(layouts, workspacePath) {
  const list = Array.isArray(layouts) ? layouts : []
  const wanted = normalizePath(workspacePath)
  const layout =
    list.find((item) => normalizePath(item?.worktreePath) === wanted) ??
    (wanted ? null : list[0] ?? null)
  if (!layout) return null

  const root = layout.root && typeof layout.root === 'object' ? layout.root : {}
  const tabs = Array.isArray(root.tabs) ? root.tabs : []
  const tab = tabs.find((item) => item.tabId === root.activeTabId) ?? tabs[0] ?? null
  if (!tab) return null

  const byLeaf = findPaneByLeaf(tab.panes, tab.activeLeafId)
  if (byLeaf?.handle) return byLeaf.handle
  return findActivePane(tab.panes)?.handle ?? null
}

function run(file, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(error)
        else resolve(stdout)
      }
    )
  })
}

export async function readActiveTerminal({ workspacePath, timeoutMs = 2500 } = {}) {
  if (process.env.AGENT_FLOW_ACTIVE_TERMINAL) {
    return process.env.AGENT_FLOW_ACTIVE_TERMINAL
  }
  if (process.env.AGENT_FLOW_NO_FOCUS === '1') return null
  const cli = resolveOrcaCli()
  const key = `${cli}|${workspacePath || ''}`
  if (cache.key === key && Date.now() - cache.at < 700) return cache.handle

  const args = ['terminal', 'list', '--include-visual-layouts', '--json']
  if (workspacePath) args.push('--worktree', `path:${workspacePath}`)
  const stdout = await run(cli, args, timeoutMs)
  const parsed = JSON.parse(stdout)
  const result = parsed?.result ?? parsed
  const handle = activeTerminalFromLayouts(result?.visualLayouts, workspacePath)
  cache = { at: Date.now(), key, handle }
  return handle
}

export function resetFocusCache() {
  cache = { at: 0, key: '', handle: null }
}
