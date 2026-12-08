/**
 * 模型目录变更通知：后台重拉发现模型集合变了，就通知宿主刷新主界面选择器。
 *
 * 为什么需要：上游上新模型 / 下线模型不会主动推给我们，只能我们去拉。缓存 10 分钟
 * 过期后 adapter 会自动重拉，但以前那次重拉是「静默」的 —— 宿主的选择器还停留在
 * 旧目录，用户得手动点「刷新模型」。这里在重拉成功后比对模型 id 集合，真的变了才
 * 通知一次，于是整条链路变成全自动。
 *
 * 两个防坑点：
 *   1. 只在「之前已经给过宿主一份目录」且「集合确实变了」时才通知 —— 首次拉取
 *      是宿主自己来问的，再通知回去没有意义。
 *   2. 通知放到下一个宏任务里发，绝不在当前调用栈里同步 emit —— 宿主收到事件会
 *      回头调 listModels，同步重入会把正在返回的那次调用搅乱。
 *
 * @module dsh-workbuddy/model-change
 */

/** 目录签名：模型 id 排序后拼接，顺序变化不算变更。 */
function signatureOf(models) {
  return (Array.isArray(models) ? models : [])
    .map((m) => (typeof m === 'string' ? m : m?.id))
    .filter(Boolean)
    .sort()
    .join('\n')
}

/**
 * @param {Function} [onModelsChanged] - (provider) => void，由插件接上 ctx.emit
 * @returns {{ note: (provider: string, models: Array, opts?: {force?: boolean}) => boolean }}
 */
export function createModelChangeNotifier(onModelsChanged) {
  const lastSignature = new Map()
  return {
    /**
     * 记录这次拉到的目录；集合变了就异步通知宿主。
     * @returns {boolean} 是否真的发了通知
     */
    note(provider, models, { force = false } = {}) {
      const next = signatureOf(models)
      const prev = lastSignature.get(provider)
      lastSignature.set(provider, next)
      // 首次拉取（prev === undefined）不发：宿主正在问的就是这一次。
      if (prev === undefined || prev === next) return false
      // 强刷是用户点按钮触发的，设置页接口已经通知过宿主了，不必重复。
      if (force) return false
      if (typeof onModelsChanged !== 'function') return false
      const timer = setTimeout(() => {
        try { onModelsChanged(provider) } catch { /* 通知失败不能影响对话 */ }
      }, 0)
      timer?.unref?.()
      return true
    },
  }
}
