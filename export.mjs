// Clean WeChat article HTML and rewrite image sources to local files.
import path from 'node:path';

const LAZY_ATTRS = [
  'data-src',
  'data-original',
  'data-bak-src',
  'data-actualsrc',
  'data-src-large',
  '_src',
];

const DROP_TAGS = [
  'script',
  'style',
  'noscript',
  'iframe',
  'mp-common-profile',
  'mp-miniprogram',
  'mp-common-videosnap',
  'qqmusic',
  'mpvoice',
  'svg',
];

const DROP_ATTR = [
  'data-ratio',
  'data-w',
  'data-h',
  'data-s',
  'data-type',
  'data-imgfileid',
  'data-audio-remote',
  'data-video-remote',
  'data-original-wh',
  'data-fail',
  'data-role',
  'data-original-style',
  'data-index',
  'data-width',
  'data-height',
  'data-croporisrc',
  'data-cropx1',
  'data-cropx2',
  'data-cropy1',
  'data-cropy2',
];

/** Pull every image URL out of the raw content, in document order. */
export function collectImages(contentHtml, pageUrl) {
  const urls = [];
  const seen = new Set();

  const push = (raw) => {
    if (!raw) return;
    let value = String(raw).trim().replace(/^['"]|['"]$/g, '');
    if (!value || value.startsWith('data:')) return;
    let absolute;
    try {
      absolute = new URL(value, pageUrl).href;
    } catch {
      return;
    }
    if (!/^https?:/i.test(absolute)) return;
    if (seen.has(absolute)) return;
    seen.add(absolute);
    urls.push(absolute);
  };

  const imgRe = /<img\b[^>]*>/gi;
  let m;
  while ((m = imgRe.exec(contentHtml)) !== null) {
    const tag = m[0];
    let best;
    for (const name of LAZY_ATTRS) {
      const re = new RegExp(`${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i');
      const hit = tag.match(re);
      if (hit) {
        const v = hit[2] !== undefined ? hit[2] : hit[3];
        if (v && !v.startsWith('data:')) {
          best = v;
          break;
        }
      }
    }
    if (!best) {
      const src = tag.match(/src\s*=\s*("([^"]*)"|'([^']*)')/i);
      if (src) best = src[2] !== undefined ? src[2] : src[3];
    }
    push(best);
  }

  // srcset / background-image carriers sometimes hold the only usable copy.
  return urls;
}

function guessExtension(url, contentType) {
  const type = String(contentType || '').toLowerCase();
  if (type.includes('png')) return '.png';
  if (type.includes('jpeg') || type.includes('jpg')) return '.jpg';
  if (type.includes('gif')) return '.gif';
  if (type.includes('webp')) return '.webp';
  if (type.includes('svg')) return '.svg';
  if (type.includes('bmp')) return '.bmp';

  const clean = String(url).split('?')[0].split('#')[0];
  const ext = path.extname(clean).toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp'].includes(ext)) {
    return ext === '.jpeg' ? '.jpg' : ext;
  }
  // WeChat's `wx_fmt` query is the reliable fallback.
  const fmt = String(url).match(/wx_fmt=([a-z0-9]+)/i);
  if (fmt) {
    const f = fmt[1].toLowerCase();
    return f === 'jpeg' ? '.jpg' : `.${f}`;
  }
  return '.jpg';
}

/**
 * Normalise the article body and map every image to a local file name.
 *
 * @param {string} contentHtml raw #js_content inner HTML
 * @param {{ url: string, buffer: Buffer, contentType: string }[]} downloaded
 * @param {string} pageUrl
 */
export function rewriteContent(contentHtml, downloaded, pageUrl) {
  const map = new Map();
  let index = 0;
  for (const item of downloaded) {
    index += 1;
    const ext = guessExtension(item.url, item.contentType);
    const name = `image-${String(index).padStart(2, '0')}${ext}`;
    map.set(item.url, { name, path: `images/${name}` });
  }

  let html = contentHtml;

  // Drop non-content embeds outright.
  for (const tag of DROP_TAGS) {
    const re = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, 'gi');
    html = html.replace(re, '');
    const selfClose = new RegExp(`<${tag}\\b[^>]*/>`, 'gi');
    html = html.replace(selfClose, '');
  }

  // Rewrite <img> tags: resolve lazy attributes, point src at the local file.
  html = html.replace(/<img\b[^>]*>/gi, (tag) => {
    let chosen;
    for (const name of LAZY_ATTRS) {
      const re = new RegExp(`${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i');
      const hit = tag.match(re);
      if (hit) {
        const v = hit[2] !== undefined ? hit[2] : hit[3];
        if (v && !v.startsWith('data:')) {
          chosen = v;
          break;
        }
      }
    }
    if (!chosen) {
      const src = tag.match(/src\s*=\s*("([^"]*)"|'([^']*)')/i);
      if (src) chosen = src[2] !== undefined ? src[2] : src[3];
    }
    if (!chosen) return '';

    let absolute;
    try {
      absolute = new URL(chosen.trim().replace(/^['"]|['"]$/g, ''), pageUrl).href;
    } catch {
      return '';
    }
    const entry = map.get(absolute);
    if (!entry) return '';

    const altMatch = tag.match(/alt\s*=\s*("([^"]*)"|'([^']*)')/i);
    const alt = altMatch ? (altMatch[2] !== undefined ? altMatch[2] : altMatch[3]) : '';
    const altAttr = alt ? ` alt="${alt.replace(/"/g, '&quot;')}"` : '';
    return `<img src="${entry.path}"${altAttr} data-original-url="${absolute.replace(/"/g, '&quot;')}" />`;
  });

  // Strip inline event handlers and leftover data-* bookkeeping.
  html = html.replace(/\son(?:click|load|error|mouse\w+)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  for (const name of DROP_ATTR) {
    const re = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|[^\\s>]+)`, 'gi');
    html = html.replace(re, '');
  }

  // WeChat hides the body until JS runs; make it visible in the export.
  html = html.replace(/visibility\s*:\s*hidden/gi, '');

  return { html: tidy(html), images: [...map.values()] };
}

/** Collapse runs of empty markup so the exported HTML stays readable. */
function tidy(html) {
  return html
    .replace(/<p\b[^>]*>\s*(?:&nbsp;|\s|<br\s*\/?>)*<\/p>/gi, '')
    .replace(/(?:<br\s*\/?>\s*){3,}/gi, '<br /><br />')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Very small HTML-to-text conversion used for the Markdown export. */
export function htmlToMarkdown(html, images) {
  const byPath = new Map(images.map((i) => [i.path, i.name]));
  let text = html;

  text = text.replace(/<img\b[^>]*src\s*=\s*("([^"]*)"|'([^']*)')[^>]*>/gi, (tag, _w, dq, sq) => {
    const src = (dq !== undefined ? dq : sq) || '';
    const altMatch = tag.match(/alt\s*=\s*("([^"]*)"|'([^']*)')/i);
    const alt = altMatch ? (altMatch[2] !== undefined ? altMatch[2] : altMatch[3]) : '';
    const local = byPath.get(src) || src.split('/').pop();
    return `\n\n![${alt || ''}](${src})\n\n`;
  });

  text = text.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_w, level, inner) => {
    return `\n\n${'#'.repeat(Number(level))} ${inline(inner)}\n\n`;
  });
  text = text.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_w, inner) => `\n- ${inline(inner)}`);
  text = text.replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, (_w, inner) => {
    return `\n\n> ${inline(inner).replace(/\n/g, '\n> ')}\n\n`;
  });
  // Block containers: keep their children's line structure rather than
  // flattening the whole block into one run of inline text.
  text = text.replace(/<(p|section|div)[^>]*>([\s\S]*?)<\/\1>/gi, (_w, _t, inner) => {
    const body = blockish(inner);
    return body ? `\n\n${body}\n\n` : '\n\n';
  });
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<[^>]+>/g, '');
  text = decodeBasic(text);

  return text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function inline(html) {
  let s = html
    .replace(/<strong[^>]*>([\s\S]*?)<\/strong>/gi, '**$1**')
    .replace(/<b[^>]*>([\s\S]*?)<\/b>/gi, '**$1**')
    .replace(/<em[^>]*>([\s\S]*?)<\/em>/gi, '*$1*')
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, '`$1`')
    .replace(/<a[^>]*href\s*=\s*("([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi, (_w, _q, dq, sq, txt) => {
      const href = dq !== undefined ? dq : sq;
      return `[${inline(txt)}](${href})`;
    })
    .replace(/<img\b[^>]*>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  return decodeBasic(s).replace(/[ \t]+/g, ' ').trim();
}

/**
 * Render a container's children while preserving the line breaks produced by
 * lists, paragraphs and <br>, so a bullet list stays a list in Markdown.
 */
function blockish(html) {
  // Turn block boundaries into real newlines, but leave every inline-level
  // tag (a, strong, em, code) intact so `inline()` can convert it to Markdown.
  let s = html;
  s = s.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_w, inner) => `\n- ${inline(inner)}`);
  s = s.replace(/<\/?(p|section|div|h[1-6]|ul|ol)\b[^>]*>/gi, '\n');
  s = s.replace(/<br\s*\/?>/gi, '\n');

  return s
    .split('\n')
    .map((line) => inline(line))
    .filter((line, index, all) => line || (all[index - 1] && all[index + 1]))
    .join('\n')
    .trim();
}

function decodeBasic(s) {
  return String(s)
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&ldquo;/g, '“')
    .replace(/&rdquo;/g, '”')
    .replace(/&mdash;/g, '—')
    .replace(/&hellip;/g, '…');
}

/** Build the standalone HTML file written into the zip. */
export function buildExportHtml({ title, author, accountName, publishedAt, sourceUrl, contentHtml }) {
  const metaParts = [accountName && `公众号：${accountName}`, author && `作者：${author}`, publishedAt && `发布：${publishedAt}`]
    .filter(Boolean)
    .join(' · ');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light; }
  body {
    margin: 0; padding: 32px 16px 64px;
    background: #f5f6f7;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    color: #222; line-height: 1.75; font-size: 16px;
  }
  .sheet {
    max-width: 720px; margin: 0 auto; background: #fff; border-radius: 10px;
    padding: 36px 40px 48px; box-shadow: 0 2px 16px rgba(0,0,0,.06);
  }
  h1.title { font-size: 24px; line-height: 1.45; margin: 0 0 12px; font-weight: 700; }
  .meta { color: #8c8c8c; font-size: 13px; margin: 0 0 8px; word-break: break-all; }
  .meta a { color: #576b95; text-decoration: none; }
  .content img { max-width: 100%; height: auto; display: block; margin: 22px auto; border-radius: 4px; }
  .content p { margin: 0 0 1.2em; }
  .content a { color: #576b95; }
  .content blockquote {
    margin: 1.2em 0; padding: 12px 16px; background: #f7f7f7;
    border-left: 3px solid #d9d9d9; color: #4a4a4a;
  }
  .content ul, .content ol { padding-left: 1.4em; margin: 0 0 1.2em; }
  .content li { margin: 0.3em 0; }
  @media (max-width: 640px) { body { padding: 0; background: #fff; } .sheet { padding: 24px 18px 40px; box-shadow: none; border-radius: 0; } }
</style>
</head>
<body>
<div class="sheet">
  <h1 class="title">${escapeHtml(title)}</h1>
  <p class="meta">${escapeHtml(metaParts)}</p>
  <p class="meta">来源：<a href="${escapeHtml(sourceUrl)}" target="_blank" rel="noreferrer">${escapeHtml(sourceUrl)}</a></p>
  <hr />
  <div class="content">
${contentHtml}
  </div>
</div>
</body>
</html>
`;
}

export function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 全项目唯一的免责声明文案，界面、导出文件、说明都从这里取。 */
export const DISCLAIMER = {
  org: '学生职业发展协会',
  contactEmail: 'wgr12333@outlook.com',
  github: 'https://github.com/i11ustriouS',
  lines: [
    '本工具仅供学习交流使用，严禁用于任何商业用途。',
    '未经原作者授权，严禁转载、二次传播或用于公开发布。',
    '本工具仅供学生职业发展协会内部使用，不对外提供。',
    '导出内容的一切侵权、转载及由此产生的法律责任由使用者自行承担，与作者无关。',
  ],
};

/** 生成纯文本版免责声明（用于说明文件、meta.json）。 */
export function disclaimerText() {
  return [
    '免责声明',
    '--------',
    ...DISCLAIMER.lines.map((line) => `· ${line}`),
    '',
    `适用对象：${DISCLAIMER.org}内部`,
    `联系方式：${DISCLAIMER.contactEmail}`,
    `GitHub：${DISCLAIMER.github}`,
  ].join('\n');
}

/** 生成 HTML 版免责声明（用于导出页面与微信复制版）。 */
export function disclaimerHtml({ inline = false } = {}) {
  const style = inline
    ? 'margin:28px 0 0;padding:14px 16px;border-top:1px solid #e5e6eb;color:#8c8c8c;font-size:12px;line-height:1.8;'
    : '';
  const items = DISCLAIMER.lines
    .map((line) => `<li style="margin:0 0 4px;">${escapeHtml(line)}</li>`)
    .join('');
  return `<div class="disclaimer" style="${style}">
<p style="margin:0 0 8px;font-weight:600;color:#b26a00;">免责声明</p>
<ul style="margin:0 0 8px;padding-left:1.2em;list-style:disc;">${items}</ul>
<p style="margin:0 0 4px;">适用对象：${escapeHtml(DISCLAIMER.org)}内部使用</p>
<p style="margin:0 0 4px;">联系方式：<a href="mailto:${escapeHtml(DISCLAIMER.contactEmail)}" style="color:#576b95;">${escapeHtml(DISCLAIMER.contactEmail)}</a></p>
<p style="margin:0;">GitHub：<a href="${escapeHtml(DISCLAIMER.github)}" target="_blank" rel="noreferrer" style="color:#576b95;">${escapeHtml(DISCLAIMER.github)}</a></p>
</div>`;
}

/**
 * A body fragment with inline styles only — safe to paste straight into the
 * WeChat editor, which discards <style> blocks and classes.
 */
export function buildWechatPasteHtml({ title, contentHtml }) {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8" /><title>${escapeHtml(title)}</title></head>
<body style="margin:0;padding:16px;font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;font-size:15px;line-height:1.75;color:#3f3f3f;background:#fff;">
<h1 style="font-size:22px;line-height:1.4;font-weight:700;margin:0 0 18px;color:#2c2c2c;">${escapeHtml(title)}</h1>
${contentHtml}
</body></html>
`;
}

const WECHAT_CDN = /(^|\.)(qpic\.cn|mmbiz\.qpic\.cn|mmbiz\.qlogo\.cn)$/i;

/** True when a browser-side paste can let WeChat fetch this image directly. */
export function isWechatFetchable(url) {
  try {
    const u = new URL(url);
    return WECHAT_CDN.test(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Build the HTML that should actually go to the clipboard.
 *
 * The preview renders images through this tool's own `/api/image` proxy, which
 * WeChat's servers cannot reach (that would be their own 127.0.0.1). Copying
 * that markup is what makes the editor report 插入失败. Here every <img> is
 * rewritten back to the original CDN address, which WeChat can fetch; images
 * hosted elsewhere are inlined as base64 so the paste is self-contained.
 *
 * @param {string} contentHtml output of rewriteContent (imgs carry data-original-url)
 * @param {Map<string, {buffer: Buffer, contentType: string}>} buffers by original URL
 */
export function buildCopyWithImages(contentHtml, buffers) {
  let html = contentHtml.replace(/<img\b[^>]*>/gi, (tag) => {
    const origMatch = tag.match(/data-original-url\s*=\s*("([^"]*)"|'([^']*)')/i);
    const original = origMatch ? (origMatch[2] !== undefined ? origMatch[2] : origMatch[3]) : '';

    const altMatch = tag.match(/alt\s*=\s*("([^"]*)"|'([^']*)')/i);
    const alt = altMatch ? (altMatch[2] !== undefined ? altMatch[2] : altMatch[3]) : '';
    const altAttr = alt ? ` alt="${escapeHtml(alt)}"` : '';

    // Preferred: the original WeChat CDN URL — the editor fetches it itself.
    if (original && isWechatFetchable(original)) {
      return `<img src="${escapeHtml(original)}"${altAttr} style="max-width:100%;height:auto;" />`;
    }

    // Fallback: inline the bytes so no third-party fetch is needed at all.
    const buf = buffers.get(original);
    if (buf) {
      const mime = buf.contentType || 'image/jpeg';
      const b64 = Buffer.from(buf.buffer).toString('base64');
      return `<img src="data:${mime};base64,${b64}"${altAttr} style="max-width:100%;height:auto;" />`;
    }

    // Last resort: keep the original address even if unverifiable.
    return original ? `<img src="${escapeHtml(original)}"${altAttr} />` : '';
  });

  // data-original-url 只是本工具书签，不该出现在粘贴内容里。
  html = html.replace(/\sdata-original-url\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');

  // 给正文一个安全的默认样式，避免粘进编辑器后是无样式纯文本。
  html = html.replace(/<p(\s[^>]*)?>/gi, (m, attrs) => {
    if (attrs && attrs.includes('style=')) return m;
    return `<p style="margin:0 0 1.2em;line-height:1.75;color:#3f3f3f;">`;
  });

  // 复制内容保持干净：免责声明只在工具界面展示，不进入产物。
  return html;
}
