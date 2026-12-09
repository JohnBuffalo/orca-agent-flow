import assert from 'node:assert/strict'
import test from 'node:test'
import { activeTerminalFromLayouts } from '../src/focus.mjs'

const layout = {
  worktreePath: 'D:/Demo',
  root: {
    activeTabId: 'tab-2',
    tabs: [
      {
        tabId: 'tab-1',
        activeLeafId: 'leaf-1',
        panes: { type: 'terminal', handle: 'term_claude', leafId: 'leaf-1', active: true }
      },
      {
        tabId: 'tab-2',
        activeLeafId: 'leaf-2b',
        panes: {
          type: 'split',
          direction: 'horizontal',
          children: [
            { type: 'terminal', handle: 'term_opencode', leafId: 'leaf-2a', active: false },
            {
              type: 'split',
              direction: 'vertical',
              children: [
                { type: 'terminal', handle: 'term_pi_top', leafId: 'leaf-2b', active: true },
                { type: 'terminal', handle: 'term_pi_bottom', leafId: 'leaf-2c', active: false }
              ]
            }
          ]
        }
      }
    ]
  }
}

test('activeTerminalFromLayouts picks the active tab and active split leaf', () => {
  assert.equal(activeTerminalFromLayouts([layout], 'D:\\Demo'), 'term_pi_top')
})

test('activeTerminalFromLayouts matches the workspace path', () => {
  const other = { ...layout, worktreePath: 'D:/Other', root: { ...layout.root, activeTabId: 'tab-1' } }
  assert.equal(activeTerminalFromLayouts([other, layout], 'D:/Demo'), 'term_pi_top')
  assert.equal(activeTerminalFromLayouts([other], 'D:/Demo'), null)
})

test('activeTerminalFromLayouts falls back to the first tab when activeTabId is missing', () => {
  const noActive = { ...layout, root: { ...layout.root, activeTabId: 'missing' } }
  assert.equal(activeTerminalFromLayouts([noActive], 'D:/Demo'), 'term_claude')
})
