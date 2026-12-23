import type { AgentLifecycleJob } from '../types'

/**
 * Render localized progress wording for an agent install/update job based on
 * structured `phase` and `action` so English UI never displays raw Chinese backend text.
 */
export function formatAgentJobMessage(job: AgentLifecycleJob, isEn: boolean): string {
  const isUpdate = job.action === 'update'
  switch (job.phase) {
    case 'preparing':
      return isEn
        ? isUpdate
          ? 'Preparing update…'
          : 'Preparing installation…'
        : isUpdate
          ? '正在准备更新环境…'
          : '正在准备隔离安装环境…'
    case 'downloading':
      return isEn ? 'Downloading official runtime package…' : '正在下载官方最新运行包…'
    case 'installing':
      return isEn ? 'Installing dependencies & entry…' : '正在安装依赖并配置本地入口…'
    case 'verifying':
      return isEn ? 'Verifying version & model capabilities…' : '正在核验版本与模型能力…'
    case 'done':
      return isEn
        ? isUpdate
          ? 'Updated to latest version'
          : 'Installed and ready'
        : isUpdate
          ? '已更新至最新版本'
          : '安装完成，已就绪'
    case 'cancelled':
      return isEn ? 'Cancelled' : '已取消操作'
    case 'error':
      return isEn ? 'Operation failed, please retry' : job.message || '操作未能完成，请重试'
    default:
      return isEn ? 'Working…' : job.message || '正在处理…'
  }
}
