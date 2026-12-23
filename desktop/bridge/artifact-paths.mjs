// Shared by the renderer and the headless agent. Explicit references allow spaces.
// Keep a URL or a command in backticks as one candidate so a suffix cannot
// accidentally become a local document link.
const references = /`([^`\r\n]{1,300})`|\[[^\]\r\n]{0,300}\]\(([^)\r\n]{1,300})\)|(?:^|[\s（(，。：“、])([\p{L}\p{N}_./-]{1,300}\.[a-z0-9]{2,10})(?![a-z0-9_/-]|\.[\p{L}\p{N}_/-])/giu

export function* artifactPaths(text) {
  for (const match of String(text || '').matchAll(references)) {
    let path = (match[1] || match[2] || match[3]).trim()
    if (match[3]) path = path.replace(/^\p{Script=Han}+(?=(?:exports|workspace)\/)/u, '')
    if (match[2] && !/^file:\/\//i.test(path)) {
      try { path = decodeURIComponent(path) } catch { continue }
    }
    yield path.replace(/^\.\//, '')
  }
}
