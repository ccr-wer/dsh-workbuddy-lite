import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  addAccount,
  listAccounts,
  currentAccount,
  activateAccount,
  removeAccount,
  markExhausted,
  resetAccount,
  updateCurrentCredential,
  publicAccount,
  setAccounts,
} from '../lib/ide-accounts.js'

const cred = (uid, extra = {}) => ({
  uid,
  token: `SECRET-${uid}`,
  refreshToken: `REFRESH-${uid}`,
  name: `user-${uid}`,
  expiresAt: Date.now() + 3600000,
  ...extra,
})

test('账号池：第一个账号默认激活；重复 uid 更新而不是新增', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-acct-'))
  addAccount('qoder-cn', cred('u1'), { home })
  const second = addAccount('qoder-cn', cred('u2'), { home })
  assert.equal(second.active, false)
  assert.equal(currentAccount('qoder-cn', { home }).uid, 'u1')

  addAccount('qoder-cn', cred('u1', { token: 'NEW' }), { home })
  assert.equal(listAccounts('qoder-cn', { home }).length, 2)
  assert.equal(currentAccount('qoder-cn', { home }).token, 'NEW')
})

test('一键切换：激活另一个账号，同时取消旧的 active', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-acct-'))
  const a = addAccount('qoder-cn', cred('a'), { home })
  const b = addAccount('qoder-cn', cred('b'), { home })
  assert.equal(activateAccount('qoder-cn', b.id, { home }), true)
  assert.equal(currentAccount('qoder-cn', { home }).uid, 'b')
  assert.equal(activateAccount('qoder-cn', 'not-exist', { home }), false)
  assert.equal(listAccounts('qoder-cn', { home }).find((x) => x.id === a.id).active, false)
})

test('额度耗尽：标记当前账号并自动切到下一个可用账号', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-acct-'))
  const a = addAccount('qoder-cn', cred('a'), { home })
  const b = addAccount('qoder-cn', cred('b'), { home })
  const switched = markExhausted('qoder-cn', a.id, { home })
  assert.equal(switched.uid, 'b')
  assert.equal(currentAccount('qoder-cn', { home }).uid, 'b')
  assert.equal(listAccounts('qoder-cn', { home }).find((x) => x.id === a.id).status, 'exhausted')

  // 全部耗尽时不崩，只回 null
  markExhausted('qoder-cn', b.id, { home })
  assert.equal(currentAccount('qoder-cn', { home }).status, 'exhausted')
})

test('额度标记半小时后自动复活，不需要用户操作', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-acct-'))
  const a = addAccount('qoder-cn', cred('a'), { home })
  const list = listAccounts('qoder-cn', { home })
  list[0].exhaustedUntil = Date.now() - 1000
  setAccounts('qoder-cn', list, { home })
  assert.equal(currentAccount('qoder-cn', { home }).status, 'ok')
})

test('重试清除耗尽标记；移除当前账号后自动顶上下一个', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-acct-'))
  const a = addAccount('qoder-cn', cred('a'), { home })
  const b = addAccount('qoder-cn', cred('b'), { home })
  markExhausted('qoder-cn', a.id, { home })
  assert.equal(resetAccount('qoder-cn', a.id, { home }), true)
  assert.equal(listAccounts('qoder-cn', { home }).find((x) => x.id === a.id).status, 'ok')

  activateAccount('qoder-cn', b.id, { home })
  removeAccount('qoder-cn', b.id, { home })
  assert.equal(currentAccount('qoder-cn', { home }).uid, 'a')
})

test('刷新后的 token 写回当前账号；公开视图绝不泄漏 token', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-acct-'))
  addAccount('qoder-cn', cred('a'), { home })
  assert.equal(updateCurrentCredential('qoder-cn', { token: 'FRESH' }, { home }), true)
  assert.equal(currentAccount('qoder-cn', { home }).token, 'FRESH')
  const view = publicAccount(currentAccount('qoder-cn', { home }))
  assert.equal(JSON.stringify(view).includes('FRESH'), false)
  assert.equal(JSON.stringify(view).includes('REFRESH-'), false)
  assert.equal(view.active, true)
})

test('平台间账号池互不影响', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-acct-'))
  addAccount('qoder-cn', cred('cn'), { home })
  addAccount('qoder-global', cred('gl'), { home })
  assert.equal(listAccounts('qoder-cn', { home }).length, 1)
  assert.equal(listAccounts('qoder-global', { home }).length, 1)
  assert.equal(currentAccount('qoder-cn', { home }).uid, 'cn')
  assert.equal(currentAccount('qoder-global', { home }).uid, 'gl')
})
