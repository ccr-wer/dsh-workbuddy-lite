import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { WorkBuddyAuth } from '../lib/auth.js'

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'wb-auth-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('没有账号态时 loggedIn 为 false，accessToken 抛带指引的错误', async () => {
  await withTempDir(async (dir) => {
    const auth = new WorkBuddyAuth({ realm: 'cn', tokenFile: join(dir, 'auth.json') })
    assert.equal(auth.loggedIn, false)
    await assert.rejects(() => auth.accessToken(), /还没有登录/)
  })
})

test('有 accessToken 时直接返回，不触发刷新', async () => {
  await withTempDir(async (dir) => {
    const tokenFile = join(dir, 'auth.json')
    const auth = new WorkBuddyAuth({ realm: 'cn', tokenFile })
    auth.logout()
    auth.state = { realm: 'cn', accessToken: 'tok', uid: 'u1' }
    assert.equal(await auth.accessToken(), 'tok')
  })
})

test('summary 不泄露令牌原文', () => {
  const auth = new WorkBuddyAuth({ realm: 'cn', tokenFile: join(tmpdir(), 'wb-auth-none.json') })
  auth.state = { realm: 'cn', accessToken: 'secret-access', refreshToken: 'secret-refresh', uid: 'u1', nickname: 'n' }
  const summary = auth.summary()
  const dumped = JSON.stringify(summary)
  assert.equal(dumped.includes('secret-access'), false)
  assert.equal(dumped.includes('secret-refresh'), false)
  assert.equal(summary.loggedIn, true)
  assert.equal(summary.nickname, 'n')
})

test('logout 清空账号态文件', () => {
  withTempDir((dir) => {
    const tokenFile = join(dir, 'auth.json')
    const auth = new WorkBuddyAuth({ realm: 'cn', tokenFile })
    auth.state = { realm: 'cn', accessToken: 'tok' }
    auth.logout()
    assert.deepEqual(JSON.parse(readFileSync(tokenFile, 'utf8')), {})
    assert.equal(auth.loggedIn, false)
  })
})
