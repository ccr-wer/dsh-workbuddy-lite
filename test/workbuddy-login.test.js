/**
 * lib/workbuddy-login.js —— WorkBuddy 国内/国际版设置页登录。
 *
 * authFactory 注入 fake auth，把轮询间隔调小到毫秒级。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createWorkBuddyLogin } from '../lib/workbuddy-login.js'

/** fake auth：可编排的 startLogin / pollLogin / logout。 */
function fakeAuth(overrides = {}) {
  const calls = { startLogin: 0, pollLogin: 0, logout: 0, written: [] }
  const auth = {
    loggedIn: false,
    startLogin: async () => { calls.startLogin++; return { state: 'st-1', authUrl: 'https://example.com/authorize?st=1' } },
    pollLogin: async () => { calls.pollLogin++; return overrides.pollSequence[calls.pollLogin - 1] ?? { pending: true } },
    logout: () => { calls.logout++; auth.loggedIn = false },
    summary: () => ({ loggedIn: true, nickname: '测试用户' }),
    ...overrides.instance,
  }
  return { auth, calls }
}

test('workbuddy-login：轮询成功后自动完成并返回账号摘要', async () => {
  const { auth, calls } = fakeAuth({ pollSequence: [{ pending: true }, { pending: false, account: { nickname: '测试用户' } }] })
  const login = createWorkBuddyLogin({ authFactory: () => auth, pollInterval: 10 })

  const out = await login.startLogin('cn')
  assert.equal(out.ok, true)
  assert.equal(out.loginUrl, 'https://example.com/authorize?st=1')
  assert.equal(calls.startLogin, 1)

  // 等后台轮询跑完两次
  await new Promise((r) => setTimeout(r, 80))
  const status = login.loginStatus('cn')
  assert.equal(status.pending, false)
  assert.equal(status.result?.ok, true)
  assert.equal(status.result?.realm, 'cn')
  assert.equal(status.result?.account?.nickname, '测试用户')
})

test('workbuddy-login：未登录时 status 干净；logout 清状态', async () => {
  const { auth, calls } = fakeAuth({
    pollSequence: [{ pending: false, account: { nickname: 'a' } }],
    instance: { loggedIn: false },
  })
  const login = createWorkBuddyLogin({ authFactory: ({ realm }) => {
    const inst = auth
    return realm === 'cn' ? inst : inst
  }, pollInterval: 10 })

  assert.equal(login.loginStatus('cn').pending, false)
  assert.equal(login.loginStatus('cn').result, null)
  assert.equal(login.loginStatus('cn').account, null)

  await login.startLogin('cn')
  await new Promise((r) => setTimeout(r, 30))
  const out = login.logout('cn')
  assert.equal(out.ok, true)
  assert.equal(calls.logout, 1)
  assert.equal(login.loginStatus('cn').account, null)
  // 未知 realm 报错
  const bad = await login.startLogin('nope')
  assert.equal(bad.ok, false)
})

test('workbuddy-login：startLogin 网络失败 → ok:false 带错误，可重试', async () => {
  const { auth } = fakeAuth({ instance: {
    startLogin: async () => { throw new Error('HTTP 502') },
  } })
  const login = createWorkBuddyLogin({ authFactory: () => auth, pollInterval: 10 })
  const out = await login.startLogin('global')
  assert.equal(out.ok, false)
  assert.match(out.error, /HTTP 502/)
  // 失败后状态干净，能再次发起
  assert.equal(login.loginStatus('global').pending, false)
})

test('workbuddy-login：同 realm 并发发起被拒绝', async () => {
  const { auth } = fakeAuth({ pollSequence: [] }) // 永远 pending
  const login = createWorkBuddyLogin({ authFactory: () => auth, pollInterval: 20 })
  const first = await login.startLogin('cn')
  assert.equal(first.ok, true)
  const second = await login.startLogin('cn')
  assert.equal(second.ok, false)
  assert.match(second.error, /已有一个/)
  await login.dispose()
})
