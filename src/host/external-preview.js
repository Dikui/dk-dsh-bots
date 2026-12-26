// Zero-dependency helper for summarizing attachment-only external messages.
export function formatExternalAttachmentPreview({ images = [], files = [], prefix = 'attachment: ' } = {}) {
  const imgList = Array.isArray(images) ? images : []
  const fileList = Array.isArray(files) ? files : []
  const all = [...imgList, ...fileList]
  if (all.length === 0) return ''
  const names = all.map(item => String(item?.name ?? '').trim()).filter(Boolean).slice(0, 3)
  if (names.length > 0) {
    const extra = all.length > names.length ? ` +${all.length - names.length}` : ''
    return `[${prefix}${names.join(', ')}${extra}]`
  }
  const tags = [
    imgList.length > 0 ? `${imgList.length} ${imgList.length === 1 ? 'image' : 'images'}` : '',
    fileList.length > 0 ? `${fileList.length} ${fileList.length === 1 ? 'file' : 'files'}` : '',
  ].filter(Boolean)
  return `[${prefix}${tags.join(', ')}]`
}
