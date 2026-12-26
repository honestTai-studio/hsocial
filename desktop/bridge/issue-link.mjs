export const REPO_SLUG = 'honestTai/hsocial'
const REPO_ISSUES_NEW_URL = `https://github.com/${REPO_SLUG}/issues/new`
const MAX_URL_BODY_CHARS = 4800
const MAX_ISSUE_URL_LENGTH = 7500

// Older desktop webviews may not implement String.toWellFormed yet.
const wellFormed = (text) => text.replace(/[\ud800-\udfff]/gu, '\ufffd')

// A Chinese character may take nine characters in the query string. Keep the
// clipboard copy intact and truncate the web form only at code point boundaries.
export function issueLink(label, title, body) {
  const base = `${REPO_ISSUES_NEW_URL}?labels=${encodeURIComponent(label)}&title=${encodeURIComponent(wellFormed(title))}&body=`
  const text = wellFormed(body)
  if (text.length <= MAX_URL_BODY_CHARS) {
    const webUrl = base + encodeURIComponent(text)
    if (webUrl.length <= MAX_ISSUE_URL_LENGTH) return { webUrl, truncatedForUrl: false }
  }
  const hint = encodeURIComponent('\n\n> 内容较长，请从工作台复制完整脱敏正文，替换此处的节选。')
  let webUrl = base
  let length = 0
  for (const char of text) {
    const part = encodeURIComponent(char)
    length += char.length
    if (length > MAX_URL_BODY_CHARS || webUrl.length + part.length + hint.length > MAX_ISSUE_URL_LENGTH) break
    webUrl += part
  }
  return { webUrl: webUrl + hint, truncatedForUrl: true }
}
