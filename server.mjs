// Local web tool: paste a WeChat article link, export images + text as a zip.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { buildZip } from './zip.mjs';
import {
  fetchText,
  requestBuffer,
  normaliseUrl,
  parseArticle,
  imageDimensions,
  FetchError,
} from './wechat.mjs';
import {
  collectImages,
  rewriteContent,
  buildExportHtml,
  buildWechatPasteHtml,
  buildCopyWithImages,
  htmlToMarkdown,
  DISCLAIMER,
  disclaimerText,
} from './export.mjs';
import * as store from './store.mjs';
import { COOKIES, cookieFor, clearCookieFor, sessionOf } from './store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(HERE, 'web');

// Windows 控制台默认按本地代码页解码；显式切到 UTF-8 让中文提示正常显示。
try {
  if (process.stdout.isTTY) process.stdout.setDefaultEncoding?.('utf8');
  if (process.platform === 'win32') {
    const { execFileSync } = await import('node:child_process');
    try {
      execFileSync('chcp', ['65001'], { stdio: 'ignore' });
    } catch {
      // 控制台不支持就算了，不影响服务本身。
    }
  }
} catch {
  // 编码设置失败不应阻止启动。
}

const PREFERRED_PORT = Number(process.env.PORT) || 8787;
// 云平台（Railway/Render/Fly/Heroku 等）要求监听 0.0.0.0；
// 本机双击启动时仍保持只监听回环地址，避免被局域网访问。
const HOST = process.env.HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');
// 部署到公网后，会话 cookie 必须带 Secure，否则会被浏览器丢弃或降级传输。
const HTTPS_READY = process.env.PUBLIC_HTTPS === '1' || Boolean(process.env.PORT);
const MAX_BODY = 1 << 20;
const CONCURRENCY = 5;

// Only proxy hosts we expect from WeChat, so this local server can never be
// turned into a general-purpose open proxy.
const IMAGE_HOST_ALLOW = ['qpic.cn', 'weixin.qq.com', 'wx.qq.com', 'qlogo.cn', 'gtimg.cn'];

const isAllowedImageHost = (hostname) => {
  const host = String(hostname || '').toLowerCase();
  return IMAGE_HOST_ALLOW.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
};

const LAZY_ATTRS = ['data-src', 'data-original', 'data-bak-src', 'data-actualsrc', 'src'];

function pickImageSource(tag) {
  for (const name of LAZY_ATTRS) {
    const re = new RegExp(`${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i');
    const hit = tag.match(re);
    if (hit) {
      const value = hit[2] !== undefined ? hit[2] : hit[3];
      if (value && !value.startsWith('data:')) return value;
    }
  }
  return '';
}

function safeFileName(input, fallback = '公众号文章') {
  const base = String(input || '')
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  if (!base || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(base)) return fallback;
  return base;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new FetchError('请求内容过大', 'BODY_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new FetchError('请求格式不正确', 'BAD_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function serveFile(res, file) {
  const html = fs.readFileSync(file, 'utf8');
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(html);
}

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd) return fwd.split(',')[0].trim().slice(0, 60);
  return String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '').slice(0, 60);
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

function proxyImageUrl(url) {
  try {
    const u = new URL(url);
    if (!isAllowedImageHost(u.hostname)) return url;
    return `/api/image?u=${encodeURIComponent(url)}`;
  } catch {
    return url;
  }
}

async function loadArticle(rawUrl, { withImages = true } = {}) {
  const url = normaliseUrl(rawUrl);

  const html = await fetchText(url, { referer: 'https://mp.weixin.qq.com/' });
  const article = parseArticle(html);

  if (!withImages) {
    return { url, article, bodyOk: [], coverOk: [], failed: [] };
  }

  const imageUrls = collectImages(article.contentHtml, url);
  // 封面候选多取几个：不同字段分辨率不同，取回来按实际像素面积挑最大的。
  const tasks = [
    ...imageUrls.map((u) => ({ kind: 'body', url: u })),
    ...article.covers.slice(0, 6).map((u) => ({ kind: 'cover', url: u })),
  ];

  const fetched = await mapLimit(tasks, CONCURRENCY, async (task) => {
    try {
      const buffer = await requestBuffer(task.url, {
        referer: 'https://mp.weixin.qq.com/',
        timeoutMs: 20000,
      });
      return { ...task, buffer, ok: true, size: imageDimensions(buffer) };
    } catch (error) {
      return { ...task, ok: false, error: error.message };
    }
  });

  const coverOk = fetched
    .filter((d) => d.ok && d.kind === 'cover')
    .sort((a, b) => imageArea(b) - imageArea(a));

  return {
    url,
    article,
    bodyOk: fetched.filter((d) => d.ok && d.kind === 'body'),
    coverOk,
    failed: fetched.filter((d) => !d.ok),
  };
}

/** 像素面积；读不出尺寸就按字节数粗估，保证排序不会崩。 */
function imageArea(item) {
  const size = item.size;
  if (size && size.width && size.height) return size.width * size.height;
  return (item.buffer?.length || 0) * 10;
}

function coverExtension(url) {
  const m = String(url).match(/wx_fmt=([a-z0-9]+)/i);
  if (m) return m[1].toLowerCase() === 'jpeg' ? '.jpg' : `.${m[1].toLowerCase()}`;
  const clean = String(url).split('?')[0];
  const ext = path.extname(clean).toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'].includes(ext)) {
    return ext === '.jpeg' ? '.jpg' : ext;
  }
  // WeChat media URLs default to jpg-sized output.
  return '.jpg';
}

function mimeForExt(ext) {
  switch (String(ext).toLowerCase()) {
    case '.png':
      return 'image/png';
    case '.gif':
      return 'image/gif';
    case '.webp':
      return 'image/webp';
    case '.bmp':
      return 'image/bmp';
    default:
      return 'image/jpeg';
  }
}

const README_TEXT = `公众号文章导出包
================

article.html       完整图文（图片已下载到 images/ 和 cover 文件，双击即可用浏览器打开）
微信复制版.html     内联样式的正文；用浏览器打开后全选（Ctrl+A/Ctrl+C），粘贴进公众号编辑器可保留排版
article.md         Markdown 版正文，方便二次编辑
meta.json          标题、公众号、作者、发布时间、原链接、下载失败的图片清单
images/            正文全部配图
cover.*            封面图

${disclaimerText()}

${DISCLAIMER.lines.map((line) => `注意：${line}`).join('\n')}
`;

const API_DISCLAIMER = {
  lines: DISCLAIMER.lines,
  org: DISCLAIMER.org,
  contactEmail: DISCLAIMER.contactEmail,
  github: DISCLAIMER.github,
  text: disclaimerText(),
};

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const route = reqUrl.pathname;
    const ip = clientIp(req);

    // ---------- 鉴权相关（无需登录）----------
    if (req.method === 'GET' && route === '/login') {
      serveFile(res, path.join(WEB_DIR, 'login.html'));
      return;
    }

    if (req.method === 'POST' && route === '/api/login') {
      const blocked = store.loginBlocked(ip);
      if (blocked > 0) {
        sendJson(res, 429, { ok: false, error: `尝试次数过多，请 ${blocked} 秒后再试` });
        return;
      }
      const body = await readJsonBody(req);
      const password = String(body.password || '').trim();

      // 密码身份由服务端判定，不信任前端传来的类型：
      // 管理员密码进后台，访问密码进工具。两级都通过时按管理员处理，
      // 因为管理员本来就有全部权限。
      const isAdmin = store.checkAdmin(password);
      const isAccess = isAdmin ? true : store.checkAccess(password);

      if (!isAdmin && !isAccess) {
        store.noteLoginFailure(ip);
        sendJson(res, 401, { ok: false, error: '密码不正确' });
        return;
      }

      store.noteLoginSuccess(ip);

      if (isAdmin) {
        // 管理员同时具备访问与后台权限，两个 cookie 一起下发。
        res.setHeader('set-cookie', [cookieFor('access'), cookieFor('admin')]);
      } else {
        res.setHeader('set-cookie', cookieFor('access'));
      }

      store.addLog({
        action: isAdmin ? '管理员登录' : '登录',
        url: '',
        title: isAdmin ? '管理后台' : '工具访问',
        ip,
        detail: '',
      });

      sendJson(res, 200, { ok: true, admin: isAdmin });
      return;
    }

    if (req.method === 'POST' && route === '/api/logout') {
      res.setHeader('set-cookie', [clearCookieFor('access'), clearCookieFor('admin')]);
      sendJson(res, 200, { ok: true });
      return;
    }

    // 健康检查保持开放，方便脚本判断服务是否在跑。
    if (req.method === 'GET' && route === '/api/health') {
      sendJson(res, 200, { ok: true, name: 'wechat-export' });
      return;
    }

    const session = sessionOf(req);

    // ---------- 首页：未登录跳转登录页 ----------
    if (req.method === 'GET' && (route === '/' || route === '/index.html')) {
      if (!session.access) {
        res.writeHead(302, { location: '/login' });
        res.end();
        return;
      }
      serveFile(res, path.join(WEB_DIR, 'index.html'));
      return;
    }

    // ---------- 管理后台 ----------
    if (req.method === 'GET' && (route === '/admin' || route === '/admin.html')) {
      if (!session.admin) {
        res.writeHead(302, { location: '/login' });
        res.end();
        return;
      }
      serveFile(res, path.join(WEB_DIR, 'admin.html'));
      return;
    }

    if (route.startsWith('/api/admin/')) {
      if (!session.admin) {
        sendJson(res, 401, { ok: false, error: '需要管理员登录' });
        return;
      }

      if (req.method === 'GET' && route === '/api/admin/overview') {
        sendJson(res, 200, {
          ok: true,
          stats: store.stats(),
          passwords: {
            access: Boolean(store.hasPasswords()),
            admin: Boolean(store.hasPasswords()),
          },
        });
        return;
      }

      if (req.method === 'GET' && route === '/api/admin/logs') {
        const limit = Math.min(Number(reqUrl.searchParams.get('limit')) || 200, 500);
        const offset = Math.max(Number(reqUrl.searchParams.get('offset')) || 0, 0);
        const action = reqUrl.searchParams.get('action') || '';
        sendJson(res, 200, { ok: true, ...store.listLogs({ limit, offset, action }) });
        return;
      }

      if (req.method === 'GET' && route === '/api/admin/logs/download') {
        const format = reqUrl.searchParams.get('format') === 'json' ? 'json' : 'csv';
        const action = reqUrl.searchParams.get('action') || '';
        const all = store.listLogs({ limit: 100000, offset: 0, action });

        const stamp = new Date().toISOString().slice(0, 10);
        const base = `解析记录-${stamp}${action ? '-' + action : ''}`;

        let payload;
        let mime;
        let ext;
        if (format === 'json') {
          payload = Buffer.from(
            JSON.stringify(
              {
                导出时间: new Date().toISOString(),
                记录总数: all.total,
                筛选: action || '全部',
                记录: all.items,
              },
              null,
              2,
            ),
            'utf8',
          );
          mime = 'application/json; charset=utf-8';
          ext = 'json';
        } else {
          payload = Buffer.from(buildLogsCsv(all.items), 'utf8');
          mime = 'text/csv; charset=utf-8';
          ext = 'csv';
        }

        // CSV 里带 BOM 能让 Excel 正确识别 UTF-8 中文，否则会乱码。
        const body = format === 'csv' ? Buffer.concat([Buffer.from('\ufeff', 'utf8'), payload]) : payload;

        store.addLog({
          action: '下载记录',
          url: '',
          title: format === 'json' ? 'JSON' : 'CSV',
          ip,
          detail: `${all.total} 条`,
        });

        res.writeHead(200, {
          'content-type': mime,
          'content-length': body.length,
          'content-disposition': `attachment; filename="logs-${stamp}.${ext}"; filename*=UTF-8''${encodeURIComponent(`${base}.${ext}`)}`,
          'cache-control': 'no-store',
        });
        res.end(body);
        return;
      }

      if (req.method === 'POST' && route === '/api/admin/clear-logs') {
        store.clearLogs();
        sendJson(res, 200, { ok: true });
        return;
      }

      sendJson(res, 404, { ok: false, error: '未知的管理接口' });
      return;
    }

    // ---------- 以下所有接口都要求访问密码 ----------
    if (route.startsWith('/api/') && !session.access) {
      sendJson(res, 401, { ok: false, error: '请先登录' });
      return;
    }

    if (req.method === 'GET' && route === '/api/image') {
      const target = reqUrl.searchParams.get('u');
      if (!target) {
        sendJson(res, 400, { ok: false, error: '缺少 u 参数' });
        return;
      }
      let parsed;
      try {
        parsed = new URL(target);
      } catch {
        sendJson(res, 400, { ok: false, error: '图片地址不合法' });
        return;
      }
      if (!isAllowedImageHost(parsed.hostname)) {
        sendJson(res, 403, { ok: false, error: '不支持代理该域名' });
        return;
      }
      try {
        const buf = await requestBuffer(target, { referer: 'https://mp.weixin.qq.com/' });
        res.writeHead(200, {
          'content-type': 'image/jpeg',
          'content-length': buf.length,
          'cache-control': 'public, max-age=86400',
        });
        res.end(buf);
      } catch (error) {
        sendJson(res, 502, { ok: false, error: error.message });
      }
      return;
    }

    if (req.method === 'POST' && route === '/api/cover') {
      const body = await readJsonBody(req);
      const url = normaliseUrl(body.url);

      // 只抓文章页里的封面，避免这个接口被当成任意图片下载器。
      const html = await fetchText(url, { referer: 'https://mp.weixin.qq.com/' });
      const article = parseArticle(html);

      if (!article.covers.length) {
        throw new FetchError('这篇文章没有找到封面图', 'NO_COVER');
      }

      // 把候选（含原图尺寸变体）都下下来，按实际像素面积取最大的一张。
      // 微信不同字段给的分辨率不一样，直接取第一个经常拿到压缩版。
      const candidates = article.covers.slice(0, 6);
      const results = await mapLimit(candidates, 3, async (candidate) => {
        try {
          const buffer = await requestBuffer(candidate, {
            referer: 'https://mp.weixin.qq.com/',
            timeoutMs: 20000,
          });
          return { candidate, buffer, ok: true, size: imageDimensions(buffer) };
        } catch (error) {
          return { candidate, ok: false, error: error.message };
        }
      });

      const okList = results
        .filter((r) => r.ok)
        .sort((a, b) => imageArea(b) - imageArea(a));

      if (!okList.length) {
        const firstError = results.find((r) => !r.ok)?.error;
        throw new FetchError(`封面图下载失败：${firstError?.message || '未知原因'}`, 'COVER_FAILED');
      }

      const best = okList[0];
      const ext = coverExtension(best.candidate);
      const name = `${safeFileName(article.title, '封面图')}-封面${ext}`;
      const dims = best.size ? `${best.size.width}x${best.size.height}` : '尺寸未知';

      store.addLog({
        action: '下载封面',
        url,
        title: article.title,
        ip,
        ok: true,
        detail: `${ext} · ${dims} · ${Math.round(best.buffer.length / 1024)}KB`,
      });

      res.writeHead(200, {
        'content-type': mimeForExt(ext),
        'content-length': best.buffer.length,
        'content-disposition': `attachment; filename="cover${ext}"; filename*=UTF-8''${encodeURIComponent(name)}`,
        'cache-control': 'no-store',
        'x-cover-size': `${best.size?.width || 0}x${best.size?.height || 0}`,
      });
      res.end(best.buffer);
      return;
    }

    if (req.method === 'POST' && route === '/api/preview') {
      const body = await readJsonBody(req);
      const loaded = await loadArticle(body.url, { withImages: false });

      const contentHtml = loaded.article.contentHtml.replace(/<img\b[^>]*>/gi, (tag) => {
        const chosen = pickImageSource(tag);
        if (!chosen) return '';
        let abs;
        try {
          abs = new URL(chosen, loaded.url).href;
        } catch {
          return '';
        }
        return `<img src="${proxyImageUrl(abs)}" loading="lazy" />`;
      });

      store.addLog({
        action: '解析',
        url: loaded.url,
        title: loaded.article.title,
        ip,
        ok: true,
        detail: `${loaded.article.accountName || '未署名公众号'} · ${
          collectImages(loaded.article.contentHtml, loaded.url).length
        } 张配图`,
      });

      sendJson(res, 200, {
        ok: true,
        title: loaded.article.title,
        author: loaded.article.author,
        accountName: loaded.article.accountName,
        publishedAt: loaded.article.publishedAt,
        cover: loaded.article.covers[0] ? proxyImageUrl(loaded.article.covers[0]) : '',
        imageCount: collectImages(loaded.article.contentHtml, loaded.url).length,
        contentHtml,
        url: loaded.url,
        isAdmin: session.admin,
      });
      return;
    }

    if (req.method === 'POST' && route === '/api/copy') {
      const body = await readJsonBody(req);
      const loaded = await loadArticle(body.url, { withImages: true });

      store.addLog({
        action: '复制正文',
        url: loaded.url,
        title: loaded.article.title,
        ip,
        ok: true,
        detail: loaded.article.accountName || '',
      });

      const { html: contentHtml } = rewriteContent(
        loaded.article.contentHtml,
        loaded.bodyOk,
        loaded.url,
      );

      // 原始 URL -> 字节，供 base64 兜底内嵌。
      const buffers = new Map();
      for (const d of loaded.bodyOk) {
        buffers.set(d.url, { buffer: d.buffer, contentType: d.contentType || 'image/jpeg' });
      }

      const copyHtml = buildCopyWithImages(contentHtml, buffers);

      sendJson(res, 200, {
        ok: true,
        title: loaded.article.title,
        html: copyHtml,
        inlineImages: (copyHtml.match(/data:image\//g) || []).length,
        directImages: (copyHtml.match(/<img\b/gi) || []).length,
        failed: loaded.failed.map((f) => ({ url: f.url, error: f.error })),
        disclaimer: API_DISCLAIMER,
      });
      return;
    }

    if (req.method === 'POST' && route === '/api/export') {
      const body = await readJsonBody(req);
      const loaded = await loadArticle(body.url, { withImages: true });

      const { html: contentHtml, images } = rewriteContent(
        loaded.article.contentHtml,
        loaded.bodyOk,
        loaded.url,
      );

      store.addLog({
        action: '导出',
        url: loaded.url,
        title: loaded.article.title,
        ip,
        ok: true,
        detail: `${images.length} 张配图${
          loaded.failed.length ? ` · ${loaded.failed.length} 张失败` : ''
        }`,
      });

      const stamp = new Date().toISOString().slice(0, 10);
      const baseName = safeFileName(loaded.article.title);
      const entries = [];

      entries.push({
        name: 'article.html',
        data: buildExportHtml({
          title: loaded.article.title,
          author: loaded.article.author,
          accountName: loaded.article.accountName,
          publishedAt: loaded.article.publishedAt,
          sourceUrl: loaded.url,
          contentHtml,
        }),
      });

      // 「微信复制版」要能在浏览器里全选复制后直接粘进编辑器，
      // 所以同样要换成微信能抓取的地址，而不是 ZIP 内的相对路径。
      const pasteBuffers = new Map();
      for (const d of loaded.bodyOk) {
        pasteBuffers.set(d.url, { buffer: d.buffer, contentType: d.contentType || 'image/jpeg' });
      }

      entries.push({
        name: '微信复制版.html',
        data: buildWechatPasteHtml({
          title: loaded.article.title,
          contentHtml: buildCopyWithImages(contentHtml, pasteBuffers),
        }),
      });

      entries.push({
        name: 'article.md',
        data: buildMarkdownFile(
          loaded.article,
          htmlToMarkdown(contentHtml, images),
          loaded.url,
        ),
      });

      // rewriteContent numbers images in the same order as bodyOk.
      for (let i = 0; i < images.length; i += 1) {
        const source = loaded.bodyOk[i];
        if (!source) continue;
        entries.push({
          name: images[i].path,
          data: source.buffer,
          store: source.buffer.length > 1024 * 1024,
        });
      }

      let coverName = '';
      if (loaded.coverOk.length > 0) {
        const cover = loaded.coverOk[0];
        coverName = `cover${coverExtension(cover.url)}`;
        entries.push({ name: coverName, data: cover.buffer });
      }

      entries.push({
        name: 'meta.json',
        data: Buffer.from(
          JSON.stringify(
            {
              标题: loaded.article.title,
              公众号: loaded.article.accountName,
              作者: loaded.article.author,
              发布时间: loaded.article.publishedAt,
              原文链接: loaded.url,
              封面图: coverName,
              正文图片数: images.length,
              下载失败: loaded.failed.map((f) => ({ 地址: f.url, 原因: f.error })),
              导出时间: new Date().toISOString(),
              免责声明: DISCLAIMER.lines,
              适用对象: `${DISCLAIMER.org}内部使用`,
              联系方式: DISCLAIMER.contactEmail,
              GitHub: DISCLAIMER.github,
            },
            null,
            2,
          ),
          'utf8',
        ),
      });

      entries.push({ name: '说明.txt', data: Buffer.from(README_TEXT, 'utf8') });

      const zip = buildZip(entries);
      const fileName = `${baseName}-${stamp}.zip`;

      res.writeHead(200, {
        'content-type': 'application/zip',
        'content-length': zip.length,
        'content-disposition': `attachment; filename="wechat-export-${stamp}.zip"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
        'cache-control': 'no-store',
      });
      res.end(zip);
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('未找到该页面');
  } catch (error) {
    const status = error instanceof FetchError ? 400 : 500;
    const message = error?.message || '未知错误';
    if (!res.headersSent) sendJson(res, status, { ok: false, error: message });
    else res.end();
  }
});

/** 把日志转成 CSV；字段按 RFC4180 转义，避免逗号/引号/换行破坏结构。 */
function buildLogsCsv(items) {
  const esc = (v) => {
    const s = String(v ?? '');
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = ['时间', '操作', '标题', '链接', 'IP', '明细', '结果'];
  const rows = items.map((it) =>
    [
      it.time,
      it.action,
      it.title,
      it.url,
      it.ip,
      it.detail,
      it.ok === false ? '失败' : '成功',
    ].map(esc).join(','),
  );
  return [header.join(','), ...rows].join('\r\n');
}

function buildMarkdownFile(article, bodyText, url) {
  const lines = [`# ${article.title}`, ''];
  if (article.accountName) lines.push(`> 公众号：${article.accountName}`);
  if (article.author) lines.push(`> 作者：${article.author}`);
  if (article.publishedAt) lines.push(`> 发布：${article.publishedAt}`);
  lines.push(`> 原文：${url}`, '');
  return Buffer.from(`${lines.join('\n')}\n${bodyText}\n`, 'utf8');
}

function tryListen(port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener('listening', onListening);
      if (error.code === 'EADDRINUSE' || error.code === 'EACCES') resolve(false);
      else reject(error);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve(true);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, HOST);
  });
}

let port = 0;
for (let p = PREFERRED_PORT; p < PREFERRED_PORT + 20 && !port; p += 1) {
  if (await tryListen(p)) port = p;
}

if (!port) {
  console.error(`端口 ${PREFERRED_PORT}-${PREFERRED_PORT + 19} 都被占用，无法启动。`);
  process.exit(1);
}

const localUrl = `http://127.0.0.1:${port}`;
const publicUrl = process.env.PUBLIC_URL || localUrl;

// 首次启动生成两个随机密码，只在这里打印一次。
const bootstrap = store.bootstrapPasswords();

console.log('');
console.log('  公众号图文导出工具已启动');
console.log(`  监听：${HOST}:${port}`);
console.log(`  打开：${publicUrl}`);
if (HOST === '127.0.0.1') {
  console.log('  保持本窗口开启；关闭窗口即停止服务。');
} else {
  console.log('  当前监听所有网卡（部署模式）。');
}

if (bootstrap && bootstrap.fromEnv) {
  console.log('');
  console.log('  密码已按环境变量设置（ACCESS_PASSWORD / ADMIN_PASSWORD）。');
  console.log('  未设置的那一级会自动生成随机密码，重启后会变，建议两个都配。');
  console.log('  管理后台：' + publicUrl + '/admin');
} else if (bootstrap) {
  console.log('');
  console.log('  ┌────────────────────────────────────────────┐');
  console.log('  │  首次启动，已生成初始密码（请记下）        │');
  console.log('  └────────────────────────────────────────────┘');
  console.log(`    访问密码：${bootstrap.access}`);
  console.log(`    管理密码：${bootstrap.admin}`);
  console.log('');
  console.log('  管理后台：' + publicUrl + '/admin');
  console.log('  密码只显示这一次；之后可在管理后台里修改。');
}

console.log('');

// 只有在本机双击启动（Windows + 回环监听）时才自动开浏览器。
if (process.platform === 'win32' && HOST === '127.0.0.1' && !process.env.PORT) {
  try {
    spawn('cmd', ['/c', 'start', '', localUrl], { detached: true, stdio: 'ignore' }).unref();
  } catch {
    // Opening the browser is a convenience; the URL above works either way.
  }
}
