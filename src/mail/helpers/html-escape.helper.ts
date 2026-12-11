/**
 * Escape ký tự HTML đặc biệt để chống HTML/XSS injection trong nội dung email động.
 */
export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text =
    typeof value === 'string'
      ? value
      : typeof value === 'number' || typeof value === 'boolean'
        ? String(value)
        : JSON.stringify(value);
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Chỉ cho phép URL HTTP/HTTPS hợp lệ khi nhúng vào thuộc tính href/src của email.
 */
export function escapeSafeHttpUrl(url: string | null | undefined): string {
  if (!url) return '';
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    return '';
  }
  return escapeHtml(trimmed);
}
