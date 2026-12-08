/**
 * 只读自检：用本机 WorkBuddy 账号态真拉一次模型目录，按三分类打印结果。
 * 绝不打印 token / refresh token。
 */
import { sharedWorkBuddyAuth } from '../lib/auth.js'
import { fetchCatalogReport, clearModelCache } from '../lib/catalog.js'

const realm = process.argv[2] === 'global' ? 'global' : 'cn'
const auth = sharedWorkBuddyAuth({ realm })
if (!auth.loggedIn) {
  console.log(`${realm}: 未登录，跳过`)
  process.exit(0)
}
clearModelCache(realm)
const accessToken = await auth.accessToken()
const report = await fetchCatalogReport({
  realm,
  auth: { ...auth.state, accessToken },
  force: true,
  onUnauthorized: () => auth.refresh?.(),
})

const byCat = { public: [], legacy: [], alias: [] }
for (const m of report.catalog) {
  const c = m.category
  ;(byCat[c] ?? byCat.public).push(m)
}
console.log(`realm=${realm} fromFallback=${report.fromFallback} error=${report.error ?? 'none'}`)
console.log(`CLI 可用模型 ${report.models.length} 个；目录共 ${report.catalog.length} 个`)
for (const cat of ['public', 'legacy', 'alias']) {
  console.log(`\n== ${cat} (${byCat[cat].length}) ==`)
  for (const m of byCat[cat]) {
    console.log(`  ${m.id}  name=${JSON.stringify(m.name)}  desc=${JSON.stringify(String(m.description ?? '').slice(0, 60))}`)
  }
}
