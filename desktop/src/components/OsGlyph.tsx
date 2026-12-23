import { Server } from 'lucide-react'

interface OsGlyphProps {
  platform?: string | null
  headless?: boolean
  size?: number
  className?: string
  style?: React.CSSProperties
}

export function OsGlyph({ platform, headless, size = 14, className = '', style }: OsGlyphProps) {
  const key = (platform || '').toLowerCase()

  if (key === 'win32' || key === 'windows') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="currentColor"
        aria-hidden="true"
        className={`shrink-0 ${className}`}
        style={style}
      >
        <path d="M1.5 2.5h5.8v5.2H1.5V2.5zm6.6 0h6.4v5.2H8.1V2.5zm-6.6 6h5.8v5.2H1.5V8.5zm6.6 0h6.4v5.2H8.1V8.5z" />
      </svg>
    )
  }

  if (key === 'darwin' || key === 'macos' || key === 'mac') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="currentColor"
        aria-hidden="true"
        className={`shrink-0 ${className}`}
        style={style}
      >
        <path d="M10.94 8.43c-.02-1.66 1.36-2.46 1.42-2.5-.77-1.13-1.98-1.29-2.41-1.31-1.02-.1-2 .61-2.52.61-.52 0-1.32-.59-2.18-.57-1.12.02-2.16.66-2.73 1.66-1.17 2.02-.3 5.01.84 6.65.56.8 1.22 1.7 2.09 1.67.84-.03 1.16-.54 2.17-.54 1.01 0 1.3.54 2.18.52.9-.02 1.47-.82 2.02-1.62.64-.93.9-1.84.91-1.89-.02-.01-1.77-.68-1.79-2.68zM9.28 3.55c.46-.56.78-1.34.69-2.12-.67.03-1.48.45-1.96 1.01-.43.49-.8 1.29-.7 2.05.75.06 1.51-.38 1.97-.94z" />
      </svg>
    )
  }

  return (
    <Server
      size={size}
      strokeWidth={1.9}
      aria-hidden="true"
      className={`shrink-0 ${className}`}
      style={style}
    />
  )
}

export function peerTransportLabel(
  peer: { online?: boolean; transport?: 'lan' | 'relay' | null; viaReverseTunnel?: boolean } | null | undefined,
  isEn = false,
): string {
  if (!peer?.online) return isEn ? 'Offline' : '离线'
  if (peer.transport === 'lan') return isEn ? 'LAN' : '内网'
  if (peer.viaReverseTunnel) return isEn ? 'Tunnel' : '穿透'
  return isEn ? 'Relay' : '中继'
}
