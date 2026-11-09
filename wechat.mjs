// Fetch and parse a WeChat Official Account article page.
import https from 'node:https';
import http from 'node:http';
import zlib from 'node:zlib';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/130.0.0.0 Safari/537.36';

const MAX_BYTES = 12 * 1024 * 1024;

export class FetchError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'FetchError';
    this.code = code;
  }
}

/** Fetch a URL and return its decoded body as a string. */
export function fetchText(url, { referer, timeoutMs = 20000 } = {}) {
  return requestBuffer(url, { referer, timeoutMs }).then((buf) => buf.toString('utf8'));
}

/** Fetch a URL and return the raw bytes (used for images). */
export function requestBuffer(url, { referer, timeoutMs = 20000, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch {
      reject(new FetchError(`链接格式不正确：${url}`, 'BAD_URL'));
      return;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      reject(new FetchError(`只支持 http/https 链接：${url}`, 'BAD_SCHEME'));
      return;
    }

    const transport = u.protocol === 'https:' ? https : http;
    const req = transport.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: 'GET',
        headers: {
          'user-agent': UA,
          accept: 'text/html,application/xhtml+xml,image/*,*/*',
          'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'accept-encoding': 'gzip, deflate, br',
          ...(referer ? { referer } : {}),
          ...headers,
        },
      },
      (res) => {
        const { statusCode, headers: resHeaders } = res;

        if (statusCode >= 300 && statusCode < 400 && resHeaders.location) {
          res.resume();
          const next = new URL(resHeaders.location, url).href;
          requestBuffer(next, { referer, timeoutMs, headers })
            .then(resolve, reject);
          return;
        }

        if (statusCode !== 200) {
          res.resume();
          reject(new FetchError(`请求失败：HTTP ${statusCode}`, 'HTTP_STATUS'));
          return;
        }

        const encoding = String(resHeaders['content-encoding'] || '').toLowerCase();
        let stream = res;
        if (encoding === 'gzip') stream = res.pipe(zlib.createGunzip());
        else if (encoding === 'deflate') stream = res.pipe(zlib.createInflate());
        else if (encoding === 'br') stream = res.pipe(zlib.createBrotliDecompress());

        const chunks = [];
        let size = 0;
        stream.on('data', (c) => {
          size += c.length;
          if (size > MAX_BYTES) {
            stream.destroy();
            reject(new FetchError('响应内容超过 12MB，已停止', 'TOO_LARGE'));
            return;
          }
          chunks.push(c);
        });
        stream.on('end', () => resolve(Buffer.concat(chunks)));
        stream.on('error', (e) => reject(new FetchError(`读取响应失败：${e.message}`, 'STREAM')));
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new FetchError(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`, 'TIMEOUT'));
    });
    req.on('error', (e) => {
      if (e instanceof FetchError) return reject(e);
      const hint =
        e.code === 'ENOTFOUND'
          ? '域名解析失败，请检查网络'
          : e.code === 'ECONNREFUSED'
            ? '连接被拒绝'
            : e.message;
      reject(new FetchError(`网络错误：${hint}`, 'NETWORK'));
    });
    req.end();
  });
}

/** Normalise the many URL shapes WeChat uses into a canonical article URL. */
export function normaliseUrl(input) {
  const text = String(input || '').trim();
  if (!text) throw new FetchError('请输入公众号文章链接', 'EMPTY');

  // Some clients paste the whole share text; pull the first URL out of it.
  const match = text.match(/https?:\/\/[^\s"'<>]+/i);
  const raw = match ? match[0] : text;

  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new FetchError('链接格式不正确，请粘贴完整链接（以 http 开头）', 'BAD_URL');
  }

  // Local fixture/testing hosts can be allowed explicitly with
  // WECHAT_EXPORT_ALLOW_HOSTS=127.0.0.1:18080,localhost:18080
  const allowed = (process.env.WECHAT_EXPORT_ALLOW_HOSTS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const hostPort = u.host.toLowerCase();
  const isWeChat = /mp\.weixin\.qq\.com$/i.test(u.hostname);
  if (!isWeChat && !allowed.includes(hostPort)) {
    throw new FetchError(
      `只支持公众号文章（mp.weixin.qq.com），当前是 ${u.hostname}`,
      'WRONG_HOST',
    );
  }

  // Strip tracking params but keep the ones that identify the article.
  const keep = ['__biz', 'mid', 'idx', 'sn', 'chksm', 'scene'];
  const params = new URLSearchParams();
  for (const key of keep) {
    const v = u.searchParams.get(key);
    if (v) params.set(key, v);
  }

  const base = `${u.protocol}//${u.host}${u.pathname}`;
  const relevant = u.pathname.startsWith('/s/') ? '' : params.toString();
  return relevant ? `${base}?${relevant}` : base;
}

const ENTITY_MAP = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  middot: '·',
};

export function decodeEntities(input) {
  return String(input || '').replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    const mapped = ENTITY_MAP[body.toLowerCase()];
    return mapped === undefined ? whole : mapped;
  });
}

export function stripTags(html) {
  return decodeEntities(String(html || '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function attr(html, name) {
  const re = new RegExp(`${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i');
  const m = html.match(re);
  if (!m) return undefined;
  return decodeEntities(m[2] !== undefined ? m[2] : m[3]).trim();
}

function metaContent(html, property) {
  const patterns = [
    new RegExp(`<meta[^>]+property\\s*=\\s*["']${property}["'][^>]*>`, 'i'),
    new RegExp(`<meta[^>]+name\\s*=\\s*["']${property}["'][^>]*>`, 'i'),
  ];
  for (const re of patterns) {
    const tag = html.match(re);
    if (tag) {
      const c = attr(tag[0], 'content');
      if (c) return c;
    }
  }
  return undefined;
}

/**
 * 把一个封面地址展开成「可能的更高分辨率版本」。
 *
 * 微信图床（mmbiz.qpic.cn）把尺寸写在路径末段：`…/640?wx_fmt=jpeg` 是 640 宽，
 * `…/0?wx_fmt=jpeg` 才是原图。og:image 这类字段经常给的是压缩版，所以这里
 * 额外生成一个把尺寸换成 0 的变体，让下载端可以拿到大图。
 */
export function coverUrlVariants(raw) {
  const out = [];
  const push = (u) => {
    if (u && !out.includes(u)) out.push(u);
  };

  let url = String(raw || '').trim();
  if (!url || url.startsWith('data:')) return out;

  // 去掉懒加载标记，带着它有时会拿到占位图。
  url = url.replace(/([?&])wx_lazy=1(?=&|$)/g, '$1').replace(/[?&]$/, '');
  push(url);

  const m = url.match(/^(https?:\/\/mmbiz\.qpic\.cn\/[^?#]*?\/)(\d{1,4})(\?[^#]*)?$/i);
  if (m) {
    push(`${m[1]}0${m[3] || ''}`);
  }

  return out;
}

/**
 * 读取图片的像素宽高，用于在多张候选里挑最大的那张。
 * 支持 PNG / JPEG / GIF / WebP；识别不了就返回 null。
 */
export function imageDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 10) return null;

  // PNG: IHDR 紧跟在 8 字节签名后
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }

  // GIF: 6 字节头之后是小端宽高
  if (buf.length >= 10 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }

  // WebP
  if (
    buf.length >= 30 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    const kind = buf.toString('ascii', 12, 16);
    if (kind === 'VP8X') {
      return {
        width: 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16)),
        height: 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16)),
      };
    }
    if (kind === 'VP8 ') {
      return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    if (kind === 'VP8L' && buf.length >= 25) {
      const b = buf.readUInt32LE(21);
      return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
    }
    return null;
  }

  // JPEG: 扫描 SOFn 段
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) {
        i += 1;
        continue;
      }
      const marker = buf[i + 1];
      // SOF0–SOF15，跳过 DHT(C4)/JPG(C8)/DAC(CC)
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      const len = buf.readUInt16BE(i + 2);
      if (len < 2) break;
      i += 2 + len;
    }
  }

  return null;
}

export function looksLikeBlockPage(html) {
  return (
    /环境异常|完成验证|去验证|该内容已被发布者删除|此内容因违规无法查看|参数错误|链接已过期|访问过于频繁/.test(
      html.slice(0, 4000),
    ) && !html.includes('js_content')
  );
}

/**
 * Parse one WeChat article page.
 * @returns {{ title, author, publishedAt, cover, contentHtml, accountName }}
 */
export function parseArticle(html) {
  if (looksLikeBlockPage(html)) {
    throw new FetchError(
      '微信返回了验证页或错误页（可能触发了风控，或文章已删除）。请稍后重试，或在浏览器里打开确认。',
      'BLOCKED',
    );
  }

  const titleTag = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  let title =
    metaContent(html, 'og:title') ||
    metaContent(html, 'twitter:title') ||
    stripTags(titleTag ? titleTag[1] : '');

  // The h1 inside #activity-name is the authoritative title when present.
  const h1 = html.match(/<h1[^>]*id\s*=\s*["']activity-name["'][^>]*>([\s\S]*?)<\/h1>/i);
  if (h1) title = stripTags(h1[1]) || title;

  title = String(title || '').replace(/\s+/g, ' ').trim();

  // Author: <meta name="author">, then #js_name, then the meta list.
  let author = metaContent(html, 'author');
  if (!author) {
    const nameEl = html.match(/id\s*=\s*["']js_name["'][^>]*>([\s\S]*?)<\/span>/i);
    if (nameEl) author = stripTags(nameEl[1]);
  }
  if (!author) {
    const metaList = html.match(/id\s*=\s*["']meta_content["'][^>]*>([\s\S]{0,600}?)<\/div>/i);
    if (metaList) {
      const spans = metaList[1].match(/>([^<]{2,40})</g) || [];
      const candidate = spans
        .map((s) => s.slice(1, -1).trim())
        .find((s) => s && !/^[\d\-: ]+$/.test(s) && s.length <= 30);
      if (candidate) author = candidate;
    }
  }

  // Publish time: var ct = "1697xxxxxx" (epoch seconds) or an ISO meta tag.
  let publishedAt;
  const ct = html.match(/\bct\s*=\s*["']?(\d{10})["']?/);
  if (ct) publishedAt = new Date(Number(ct[1]) * 1000).toISOString();
  if (!publishedAt) {
    const metaTime =
      metaContent(html, 'article:published_time') ||
      html.match(/id\s*=\s*["']publish_time["'][^>]*>([\s\S]*?)<\/span>/i)?.[1];
    if (metaTime) {
      const cleaned = stripTags(metaTime);
      const parsed = new Date(cleaned.replace(/-/g, '/'));
      if (!Number.isNaN(parsed.getTime())) publishedAt = parsed.toISOString();
    }
  }

  // Account name.
  let accountName = metaContent(html, 'og:article:author');
  if (!accountName) {
    const nick = html.match(/var\s+nickname\s*=\s*["']([^"']*)["']/) ||
      html.match(/id\s*=\s*["']js_name["'][^>]*>([\s\S]*?)<\/span>/i);
    if (nick) accountName = decodeEntities(nick[1].replace(/<[^>]*>/g, '')).trim();
  }

  // 封面候选。
  //
  // 微信页面里能拿到封面的地方有好几处，而且分辨率不一样：
  //   msg_cdn_url / cdn_url_235_1 / cdn_url_1_1  —— 通常是原图或接近原图
  //   og:image / twitter:image                   —— 多半是压缩过的分享缩略图
  // 所以这里按「原图优先」排序，并且对 mmbiz 图床额外生成一个原图尺寸变体
  // （路径末段的数字是宽度，0 表示原始尺寸）。
  const covers = [];
  const pushCover = (raw) => {
    if (!raw) return;
    for (const url of coverUrlVariants(raw)) {
      if (!covers.includes(url)) covers.push(url);
    }
  };

  pushCover(html.match(/\bmsg_cdn_url\s*=\s*["']([^"']+)["']/)?.[1]);
  pushCover(html.match(/\bcdn_url_235_1\s*=\s*["']([^"']+)["']/)?.[1]);
  pushCover(html.match(/\bcdn_url_1_1\s*=\s*["']([^"']+)["']/)?.[1]);
  pushCover(html.match(/\bcdn_url_3_4\s*=\s*["']([^"']+)["']/)?.[1]);
  pushCover(html.match(/id\s*=\s*["']js_cover["'][^>]+(?:src|data-src)\s*=\s*["']([^"']+)["']/)?.[1]);
  pushCover(metaContent(html, 'og:image'));
  pushCover(metaContent(html, 'twitter:image'));

  const contentMatch =
    html.match(/<div[^>]*id\s*=\s*["']js_content["'][^>]*>([\s\S]*?)<\/div>\s*<\/div>/i) ||
    html.match(/<div[^>]*id\s*=\s*["']js_content["'][^>]*>([\s\S]*?)<\/div>/i);

  if (!contentMatch) {
    throw new FetchError(
      '没有在页面里找到正文（可能不是图文消息，或页面结构有变化）',
      'NO_CONTENT',
    );
  }

  // 有些文章的封面只出现在正文第一张图里，兜底取它。
  if (covers.length === 0) {
    const firstImg = contentMatch[1].match(/<img\b[^>]*>/i)?.[0] || '';
    const src =
      firstImg.match(/data-src\s*=\s*["']([^"']+)["']/i)?.[1] ||
      firstImg.match(/src\s*=\s*["']([^"']+)["']/i)?.[1];
    if (src) pushCover(src);
  }

  return {
    title: title || '未命名文章',
    author: author || '',
    accountName: accountName || '',
    publishedAt: publishedAt || '',
    covers,
    contentHtml: contentMatch[1],
  };
}
