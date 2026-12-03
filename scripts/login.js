#!/usr/bin/env node
/**
 * WorkBuddy 设备码登录：打印一条授权链接，等你在浏览器里点完，令牌落到
 * $DSH_HOME/workbuddy-auth.json（国际版是 workbuddy-auth-global.json）。
 * 跑一次就够，之后插件自己刷新。两个版本各登录一次，可以并存。
 *
 *   node scripts/login.js                 # 国内版（默认）
 *   node scripts/login.js --realm global  # 国际版
 *   node scripts/login.js --status        # 看两个版本各自的账号态
 *   node scripts/login.js --logout --realm global
 */
import { WorkBuddyAuth } from '../lib/auth.js'

const args = process.argv.slice(2)
const realmArg = args.find((a) => a.startsWith('--realm'))
const realm = realmArg
  ? (realmArg.includes('=') ? realmArg.split('=')[1] : args[args.indexOf(realmArg) + 1]) === 'global'
    ? 'global'
    : 'cn'
  : 'cn'
const tokenFileArg = args.find((a) => a.startsWith('--token-file'))
const tokenFile = tokenFileArg
  ? tokenFileArg.includes('=')
    ? tokenFileArg.split('=')[1]
    : args[args.indexOf(tokenFileArg) + 1]
  : undefined

const auth = new WorkBuddyAuth({ realm, tokenFile })

if (args.includes('--status')) {
  const rows = ['cn', 'global'].map((name) => {
    const summary = new WorkBuddyAuth({ realm: name }).summary()
    return {
      realm: name,
      登录: summary.loggedIn ? `是（${summary.nickname || summary.uid || '未知账号'}）` : '否',
      过期: summary.expiresAt ? new Date(summary.expiresAt).toLocaleString('zh-CN') : '-',
      账号态文件: summary.tokenFile,
    }
  })
  console.table(rows)
  process.exit(0)
}

if (args.includes('--logout')) {
  auth.logout()
  console.log(`已清除 WorkBuddy ${realm} 账号态（${auth.tokenFile}）。`)
  process.exit(0)
}

const { state, authUrl } = await auth.startLogin()
console.log('')
console.log(`  在浏览器里打开下面这条链接，用 WorkBuddy ${realm === 'global' ? '国际版' : '国内版'}账号授权：`)
console.log('')
console.log(`  ${authUrl}`)
console.log('')
console.log(`  账号态将写入 ${auth.tokenFile}`)
console.log('  授权完成后这个窗口会自动继续，不用回来按回车。最多等 10 分钟。')
console.log('')

const deadline = Date.now() + 10 * 60 * 1000
let dots = 0
while (Date.now() < deadline) {
  const result = await auth.pollLogin(state).catch((error) => ({ pending: true, reason: error.message }))
  if (!result.pending) {
    const account = result.account
    console.log('')
    console.log(`  登录成功：${account.nickname || account.uid || 'WorkBuddy 账号'}（${account.realm}）`)
    console.log(`  账号态已写入 ${account.tokenFile}`)
    console.log('')
    process.exit(0)
  }
  dots = (dots + 1) % 4
  process.stdout.write(`\r  等待授权${'.'.repeat(dots)}${' '.repeat(3 - dots)}`)
  await new Promise((resolve) => setTimeout(resolve, 2000))
}

console.error(`\n  超时：10 分钟内没等到授权，重跑一次 node scripts/login.js --realm ${realm}。`)
process.exit(1)
