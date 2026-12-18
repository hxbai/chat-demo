/** 搜索结果与正文引用会渲染成链接，只接受 HTTP 和 HTTPS。 */
export const isWebUrl = (value: unknown): value is string => {
  if (typeof value !== 'string') {
    return false
  }
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol)
  } catch {
    return false
  }
}
