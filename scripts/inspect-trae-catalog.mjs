/**
 * 只读自检：打印 TRAE 上游 config_info_list 里指定型号的真实字段，不打印 token。
 */
import { getIdeCredential } from '../lib/ide-platforms.js'
import { TRAE_AGENT_HOST, TRAE_ENDPOINTS, traeHeaders, traeModelsBody, parseTraeModels } from '../lib/ide-protocol.js'

const id = process.argv[2] === 'trae-global' ? 'trae-global' : 'trae-cn'
const cred = getIdeCredential(id)
if (!cred) {
  console.log(`${id}: 未登录，跳过`)
  process.exit(0)
}
const response = await fetch(`${TRAE_AGENT_HOST[id]}${TRAE_ENDPOINTS.models}`, {
  method: 'POST',
  headers: traeHeaders(cred.token, cred.uid, { stream: false }),
  body: JSON.stringify(traeModelsBody()),
})
if (!response.ok) {
  console.log(`HTTP ${response.status}`)
  process.exit(1)
}
const payload = await response.json()
const list = Array.isArray(payload?.config_info_list) ? payload.config_info_list : []
if (process.argv[3] === 'all') {
  const parsed = parseTraeModels(payload, { includeHidden: true })
  console.log(`共 ${list.length} 条，解析 ${parsed.length} 条`)
  for (const m of parsed) {
    const raw = list.find((c) => c?.config_name === m.id) ?? {}
    const dc = raw.display_config ?? {}
    console.log([
      m.id.padEnd(28),
      String(m.name).padEnd(24),
      (m.category ?? '').padEnd(8),
      `hidden=${raw.is_invisible_to_user === true}`,
      `new=${dc.is_new === true}`,
    ].join('  '))
  }
  process.exit(0)
}
const needle = /seed|step|doubao|code|preview/i
const picked = list.filter((c) => needle.test(String(c?.config_name ?? '')))
console.log(`共 ${list.length} 条，命中 ${picked.length} 条`)
for (const c of picked) {
  console.log(JSON.stringify({
    config_name: c.config_name,
    config_source: c.config_source,
    is_invisible_to_user: c.is_invisible_to_user,
    is_new: c.is_new,
    is_beta: c.is_beta,
    is_preview: c.is_preview,
    display_config: c.display_config && {
      display_name: c.display_config.display_name,
      is_new: c.display_config.is_new,
      is_beta: c.display_config.is_beta,
      is_preview: c.display_config.is_preview,
      tag: c.display_config.tag,
      tags: c.display_config.tags,
      badge: c.display_config.badge,
      description: c.display_config.description,
      model_capability: c.display_config.model_capability,
    },
  }))
}
