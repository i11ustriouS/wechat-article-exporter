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

  // Cover image candidates, best first.
  const covers = [];
  const pushCover = (v) => {
    if (!v) return;
    const url = String(v).trim();
    if (!url || url.startsWith('data:')) return;
    if (!covers.includes(url)) covers.push(url);
  };
  pushCover(metaContent(html, 'og:image'));
  pushCover(metaContent(html, 'twitter:image'));
  pushCover(html.match(/\bmsg_cdn_url\s*=\s*["']([^"']+)["']/)?.[1]);
  pushCover(html.match(/id\s*=\s*["']js_cover["'][^>]+src\s*=\s*["']([^"']+)["']/)?.[1]);

  const contentMatch =
    html.match(/<div[^>]*id\s*=\s*["']js_content["'][^>]*>([\s\S]*?)<\/div>\s*<\/div>/i) ||
    html.match(/<div[^>]*id\s*=\s*["']js_content["'][^>]*>([\s\S]*?)<\/div>/i);

  if (!contentMatch) {
    throw new FetchError(
      '没有在页面里找到正文（可能不是图文消息，或页面结构有变化）',
      'NO_CONTENT',
    );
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
