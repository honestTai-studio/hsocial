import { getName } from '@tauri-apps/api/app'
import { useEffect, useState } from 'react'
import { isMacDesktop, openMacosFilesAndFolders } from '../lib/api'
import { useDesktopI18n } from '../lib/i18n'
import type { WorkbenchProject } from '../types'

const names = { Documents: '文稿文件夹', Desktop: '桌面文件夹', Downloads: '下载文件夹' }

export function ProjectAccessNotice({ folder, compact }: {
  folder?: WorkbenchProject['deniedFolder']
  compact?: boolean
}) {
  const { t } = useDesktopI18n()
  const [app, setApp] = useState('')
  const [manual, setManual] = useState(false)
  const native = isMacDesktop()
  useEffect(() => {
    if (native) void getName().then(setApp).catch(() => {})
  }, [native])
  if (!native) {
    return <span>{t('请在启动工作台的电脑上允许终端访问项目文件夹。', 'Allow the terminal that started the workbench to access this project folder.')}</span>
  }
  const label = folder ? t(names[folder], `${folder} Folder`) : t('项目所在文件夹', 'the project folder')
  const name = app || t('当前应用', 'this app')
  const hint = compact
    ? t(`${name} 需要访问「${label}」。`, `${name} needs access to ${label}.`)
    : t(`在「文件与文件夹」中展开 ${name}，打开「${label}」。返回工作台后会自动重新读取。`,
      `In Files and Folders, expand ${name} and enable ${label}. The project will reload when you return.`)
  return <span>
    {hint}{' '}
    {manual
      ? t('请打开「系统设置 → 隐私与安全性 → 文件与文件夹」。', 'Open System Settings → Privacy & Security → Files and Folders.')
      : <button type="button" className="font-medium text-[var(--accent)] hover:underline"
          onClick={async () => { if (!await openMacosFilesAndFolders()) setManual(true) }}>
          {compact ? t('去设置', 'Open settings') : t('打开文件夹权限', 'Open folder permissions')}
        </button>}
  </span>
}
