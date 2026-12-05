import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('插件入口能加载：name / inject / apply 齐全', async () => {
  const entry = await import('../lib/index.js')
  assert.equal(entry.name, 'workbuddy')
  assert.deepEqual(entry.inject, ['llm'])
  assert.equal(typeof entry.apply, 'function')
})

test('apply 按配置注册每条路由的 adapter，并返回各自的账号态', async () => {
  const { apply } = await import('../lib/index.js')

  // 隔离动态路由文件：不能让测试读到真实 ~/.dsh 里的桥接路由。
  const home = mkdtempSync(join(tmpdir(), 'dsh-entry-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const registered = []
    const ctx = {
      llm: {
        registerAdapter(providers, adapter) {
          registered.push({ providers, adapter })
          return () => {}
        },
      },
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    }

    const accounts = apply(ctx, {
      routes: [{ provider: 'workbuddy', realm: 'cn' }, { provider: 'workbuddy-global', realm: 'global' }],
    })

    assert.deepEqual(registered.map((r) => r.providers), [
      ['workbuddy'], ['workbuddy-global'],
      ['trae-cn', 'trae-global'], ['qoder-cn', 'qoder-global'],
    ])
    assert.equal(registered.length, 4)
    assert.equal(accounts.length, 2)

    // 两条路由各自一份账号态，绝不串号。
    assert.notEqual(accounts[0].tokenFile, accounts[1].tokenFile)
    assert.equal(registered[0].adapter.providerInfo('workbuddy').name, 'WorkBuddy')
    assert.equal(registered[1].adapter.providerInfo('workbuddy-global').name, 'WorkBuddy AI')
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
  }
})
