import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveRoutes } from '../lib/routes.js'

test('不给配置时默认一条国内版路由', () => {
  const [route, ...rest] = resolveRoutes({})
  assert.equal(rest.length, 0)
  assert.equal(route.provider, 'workbuddy')
  assert.equal(route.realm, 'cn')
  assert.equal(route.displayName, 'WorkBuddy')
  assert.match(route.tokenFile, /workbuddy-auth\.json$/)
})

test('单路由简写仍然有效（老配置不破）', () => {
  const [route] = resolveRoutes({ provider: 'wb', realm: 'global', displayName: 'WB AI' })
  assert.equal(route.provider, 'wb')
  assert.equal(route.realm, 'global')
  assert.equal(route.displayName, 'WB AI')
  assert.match(route.tokenFile, /workbuddy-auth-global\.json$/)
})

test('多路由：国内版与国际版并存，各用各的账号态文件', () => {
  const routes = resolveRoutes({
    routes: [{ provider: 'workbuddy', realm: 'cn' }, { provider: 'workbuddy-global', realm: 'global' }],
  })
  assert.equal(routes.length, 2)
  assert.deepEqual(
    routes.map((r) => [r.provider, r.realm]),
    [['workbuddy', 'cn'], ['workbuddy-global', 'global']],
  )
  assert.notEqual(routes[0].tokenFile, routes[1].tokenFile)
  assert.match(routes[0].tokenFile, /workbuddy-auth\.json$/)
  assert.match(routes[1].tokenFile, /workbuddy-auth-global\.json$/)
})

test('多路由时 displayName 按版本给默认名', () => {
  const [cn, global] = resolveRoutes({ routes: [{ realm: 'cn' }, { realm: 'global' }] })
  assert.equal(cn.displayName, 'WorkBuddy')
  assert.equal(global.displayName, 'WorkBuddy AI')
  assert.equal(cn.provider, 'workbuddy')
  assert.equal(global.provider, 'workbuddy-global')
})

test('provider 重名要报错', () => {
  assert.throws(
    () => resolveRoutes({ routes: [{ provider: 'x', realm: 'cn' }, { provider: 'x', realm: 'global' }] }),
    /重复/,
  )
})

test('routes 为空数组时返回空（动态路由文件为空不能凭空造一条）', () => {
  assert.deepEqual(resolveRoutes({ routes: [], provider: 'fallback' }), [])
})

test('不传 routes 键时才回落单路由简写', () => {
  const [route] = resolveRoutes({ provider: 'fallback' })
  assert.equal(route.provider, 'fallback')
})

test('旧配置的 gateway 条目被忽略（精简版不再支持 API Key 网关）', () => {
  const routes = resolveRoutes({
    routes: [
      { type: 'gateway', provider: 'claude', baseURL: 'https://api.anthropic.com/v1', apiKey: 'k' },
      { provider: 'workbuddy', realm: 'cn' },
    ],
  })
  assert.deepEqual(routes.map((r) => r.provider), ['workbuddy'])
})
