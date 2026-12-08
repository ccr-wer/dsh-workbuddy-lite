/**
 * 只读自检：用本机 Qoder 账号态真拉一次模型目录，打印分类与上游字段，不打印 token。
 */
import { getIdeCredential } from '../lib/ide-platforms.js'
import {
  QODER, QODER_GLOBAL, buildCosyBearer, cosyHeaders, fetchQoderModels, newCosySession,
} from '../lib/qoder-protocol.js'

const id = process.argv[2] === 'qoder-global' ? 'qoder-global' : 'qoder-cn'
const cred = getIdeCredential(id)
if (!cred) {
  console.log(`${id}: 未登录，跳过`)
  process.exit(0)
}
const models = await fetchQoderModels(cred, { cfg: id === 'qoder-global' ? QODER_GLOBAL : QODER })
const cfg = id === 'qoder-global' ? QODER_GLOBAL : QODER
const session = newCosySession(cred)
const date = String(Math.floor(Date.now() / 1000))
const path = cfg.modelsPath.split('?')[0]
const rawResponse = await fetch(`${cfg.gateway}${cfg.modelsPath}`, {
  headers: cosyHeaders(session, cred, buildCosyBearer(session, date, '', path), date, 'application/json'),
})
const raw = await rawResponse.json().catch(() => ({}))
const chat = Array.isArray(raw?.chat) ? raw.chat : []

console.log(`${id}: ${models.length} 个模型`)
for (const m of models) {
  const original = chat.find((x) => x?.key === m.id) ?? {}
  console.log([
    m.id.padEnd(30),
    String(m.category ?? 'public').padEnd(8),
    `display=${JSON.stringify(original.display_name)}`,
    `tags=${JSON.stringify(original.tags ?? [])}`,
  ].join('  '))
}
