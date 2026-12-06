import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const MAX_VIDEO = 512 * 1024 * 1024;
const CHUNK = 8 * 1024 * 1024;
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const secretEqual = (a, b) => typeof a === 'string' && typeof b === 'string' &&
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export function chunkPlan(size) {
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_VIDEO) throw fail('Video phải từ 1 byte đến 512 MB.');
  return { chunk_size: Math.min(CHUNK, size), total_chunk_count: Math.max(1, Math.floor(size / CHUNK)) };
}
export function validatePost(input, creator, privateOnly) {
  if (input.consent !== true) throw fail('Cần xác nhận quyền nội dung và đồng ý đăng.');
  if (typeof input.title !== 'string' || input.title.length > 2200) throw fail('Nội dung tối đa 2200 ký tự.');
  if (!creator.privacy_level_options?.includes(input.privacy) ||
      (privateOnly && input.privacy !== 'SELF_ONLY')) throw fail('Quyền riêng tư không khả dụng.');
  if (!Number.isFinite(input.duration) || input.duration <= 0 ||
      input.duration > creator.max_video_post_duration_sec) throw fail('Thời lượng vượt giới hạn tài khoản TikTok.');
  if (!['video/mp4', 'video/quicktime', 'video/webm'].includes(input.mime)) throw fail('Chọn video MP4, MOV hoặc WebM.');
  if (input.commercial && !input.ownBrand && !input.branded) throw fail('Chọn loại nội dung thương mại.');
  if (input.branded && input.privacy === 'SELF_ONLY') throw fail('Nội dung tài trợ không thể đặt Chỉ mình tôi.');
  if (!input.commercial && (input.ownBrand || input.branded)) throw fail('Thiết lập công bố nội dung không hợp lệ.');
  return {
    title: input.title, privacy_level: input.privacy,
    disable_comment: creator.comment_disabled || input.allowComment !== true,
    disable_duet: creator.duet_disabled || input.allowDuet !== true,
    disable_stitch: creator.stitch_disabled || input.allowStitch !== true,
    brand_organic_toggle: input.ownBrand === true,
    brand_content_toggle: input.branded === true, is_aigc: input.ai === true
  };
}
async function body(req, limit) {
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw fail('Dữ liệu vượt giới hạn.', 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
export function createApp(env = process.env, fetcher = fetch) {
  const origin = new URL(env.APP_ORIGIN || 'http://localhost:3000').origin;
  const secure = origin.startsWith('https:');
  const configured = Boolean(env.TIKTOK_CLIENT_KEY && env.TIKTOK_CLIENT_SECRET);
  const privateOnly = env.TIKTOK_AUDITED !== 'true';
  const sessions = new Map();
  const timer = setInterval(() => {
    for (const [id, s] of sessions) if (s.until < Date.now()) sessions.delete(id);
  }, 60000); timer.unref();
  const callback = origin + '/auth/callback';
  function cookie(res, id) {
    res.setHeader('Set-Cookie', 'osin_session=' + id + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400' + (secure ? '; Secure' : ''));
  }
  function session(req, res) {
    const id = /(?:^|; *)osin_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
    let s = id && sessions.get(id);
    if (s && s.until > Date.now()) return s;
    if (sessions.size >= 1000) throw fail('Máy chủ bận, thử lại sau.', 503);
    const sid = randomBytes(32).toString('hex');
    s = { sid, csrf: randomBytes(24).toString('hex'), until: Date.now() + 86400000, jobs: new Map() };
    sessions.set(sid, s); cookie(res, sid); return s;
  }
  async function token(params) {
    const r = await fetcher('https://open.tiktokapis.com/v2/oauth/token/', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_key: env.TIKTOK_CLIENT_KEY, client_secret: env.TIKTOK_CLIENT_SECRET, ...params }),
      signal: AbortSignal.timeout(30000)
    });
    const data = await r.json();
    if (!r.ok || !data.access_token || !data.refresh_token) throw fail('TikTok không cấp token. Kiểm tra cấu hình app và kết nối lại.', 502);
    return { ...data, expiresAt: Date.now() + data.expires_in * 1000 };
  }
  async function access(s) {
    if (!s.tokens) throw fail('Kết nối tài khoản TikTok trước.', 401);
    if (s.tokens.expiresAt < Date.now() + 60000) {
      s.refreshing ??= token({ grant_type: 'refresh_token', refresh_token: s.tokens.refresh_token })
        .then(t => { s.tokens = t; }).finally(() => { s.refreshing = null; });
      await s.refreshing;
    }
    return s.tokens.access_token;
  }
  async function api(s, endpoint, payload = {}) {
    const r = await fetcher('https://open.tiktokapis.com/v2/' + endpoint, {
      method: 'POST', headers: { Authorization: 'Bearer ' + await access(s), 'Content-Type': 'application/json' },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(30000)
    });
    const data = await r.json();
    if (!r.ok || data.error?.code !== 'ok') throw fail('TikTok: ' + (data.error?.code || 'request_failed'), 502);
    return data.data;
  }
  function json(res, status, data) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(data));
  }
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https: data:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    try {
      const url = new URL(req.url, origin);
      const staticFiles = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'], '/icon.jpg': ['icon.base64', 'image/jpeg'], '/terms.html': ['terms.html', 'text/html'], '/privacy.html': ['privacy.html', 'text/html'] };
      if (req.method === 'GET' && staticFiles[url.pathname]) {
        const [file, type] = staticFiles[url.pathname];
        const data = await readFile(path.join(ROOT, 'public', file));
        res.writeHead(200, { 'Content-Type': type + (type.startsWith('text/') ? '; charset=utf-8' : '') }); return res.end(file === 'icon.base64' ? Buffer.from(data.toString(), 'base64') : data);
      }
      if (url.pathname === '/health') return json(res, 200, { ok: true });
      const s = session(req, res);
      if (['POST', 'PUT', 'DELETE'].includes(req.method)) {
        if (req.headers.origin !== origin || !secretEqual(req.headers['x-csrf-token'], s.csrf)) throw fail('Yêu cầu không hợp lệ. Tải lại trang.', 403);
      }
      if (req.method === 'GET' && url.pathname === '/api/session') return json(res, 200, {
        connected: Boolean(s.tokens), configured, csrf: s.csrf, privateOnly, maxBytes: MAX_VIDEO
      });
      if (req.method === 'POST' && url.pathname === '/auth/start') {
        if (!configured || !secure) throw fail('Cần cấu hình Client key, Client secret và APP_ORIGIN HTTPS trên hosting.', 503);
        if (s.lastAuth && Date.now() - s.lastAuth < 5000) throw fail('Chờ vài giây rồi thử lại.', 429);
        s.lastAuth = Date.now(); s.state = randomBytes(32).toString('hex'); s.stateUntil = Date.now() + 600000;
        const auth = new URL('https://www.tiktok.com/v2/auth/authorize/');
        auth.search = new URLSearchParams({ client_key: env.TIKTOK_CLIENT_KEY, response_type: 'code',
          scope: 'user.info.basic,video.publish', redirect_uri: callback, state: s.state }).toString();
        return json(res, 200, { url: auth.href });
      }
      if (req.method === 'GET' && url.pathname === '/auth/callback') {
        if (!s.state || s.stateUntil < Date.now() || !secretEqual(url.searchParams.get('state'), s.state)) throw fail('Phiên OAuth không hợp lệ hoặc hết hạn.', 403);
        delete s.state;
        if (url.searchParams.has('error')) { res.writeHead(303, { Location: '/?auth=denied' }); return res.end(); }
        const code = url.searchParams.get('code');
        if (!code) throw fail('TikTok không trả mã xác thực.');
        const t = await token({ grant_type: 'authorization_code', code, redirect_uri: callback });
        if (!t.scope?.split(',').includes('video.publish')) throw fail('Chưa cấp quyền video.publish.');
        // Rotate session identifier after authentication.
        sessions.delete(s.sid); s.sid = randomBytes(32).toString('hex'); s.tokens = t;
        s.csrf = randomBytes(24).toString('hex'); s.jobs.clear(); sessions.set(s.sid, s); cookie(res, s.sid);
        res.writeHead(303, { Location: '/' }); return res.end();
      }
      if (req.method === 'POST' && url.pathname === '/api/disconnect') {
        if (s.tokens) {
          const r = await fetcher('https://open.tiktokapis.com/v2/oauth/revoke/', {
            method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ client_key: env.TIKTOK_CLIENT_KEY, client_secret: env.TIKTOK_CLIENT_SECRET, token: await access(s) }),
            signal: AbortSignal.timeout(30000)
          });
          const data = await r.json();
          if (!r.ok || (data.error && data.error.code !== 'ok')) throw fail('Chưa thu hồi được quyền trên TikTok. Thử lại.', 502);
        }
        sessions.delete(s.sid); cookie(res, ''); return json(res, 200, { ok: true });
      }
      if (req.method === 'GET' && url.pathname === '/api/creator') {
        const creator = await api(s, 'post/publish/creator_info/query/');
        if (privateOnly) creator.privacy_level_options = creator.privacy_level_options.filter(p => p === 'SELF_ONLY');
        return json(res, 200, creator);
      }
      if (req.method === 'POST' && url.pathname === '/api/posts') {
        if (s.busy || [...s.jobs.values()].some(j => j.offset < j.size && !j.failed && j.until > Date.now())) throw fail('Đang có video chờ tải lên.', 409);
        s.busy = true;
        try {
          const input = JSON.parse((await body(req, 16000)).toString());
          const plan = chunkPlan(input.size);
          const creator = await api(s, 'post/publish/creator_info/query/');
          const post_info = validatePost(input, creator, privateOnly);
          const result = await api(s, 'post/publish/video/init/', { post_info,
            source_info: { source: 'FILE_UPLOAD', video_size: input.size, ...plan } });
          const target = new URL(result.upload_url);
          if (target.protocol !== 'https:' || !(target.hostname.endsWith('.tiktokapis.com') || target.hostname.endsWith('.tiktok.com'))) throw fail('Địa chỉ tải lên từ TikTok không hợp lệ.', 502);
          if (s.jobs.size >= 30) s.jobs.delete(s.jobs.keys().next().value);
          const id = randomBytes(16).toString('hex');
          s.jobs.set(id, { url: target.href, publishId: result.publish_id, size: input.size, mime: input.mime, offset: 0, plan, until: Date.now() + 3600000 });
          return json(res, 201, { id, ...plan });
        } finally { s.busy = false; }
      }
      const match = /^\/api\/posts\/([a-f0-9]{32})(\/chunk)?$/.exec(url.pathname);
      if (match) {
        const j = s.jobs.get(match[1]); if (!j) throw fail('Không tìm thấy tác vụ trong phiên này.', 404);
        if (req.method === 'PUT' && match[2]) {
          if (j.failed) throw fail('Kết quả lần tải trước chưa xác định; kiểm tra trạng thái trước khi thử lại.', 409);
          if (j.lock || j.until < Date.now() || j.offset >= j.size) throw fail('Tác vụ tải không khả dụng.', 409);
          j.lock = true;
          try {
            const count = j.plan.total_chunk_count;
            const final = j.offset / j.plan.chunk_size === count - 1;
            const length = final ? j.size - j.offset : j.plan.chunk_size;
            if (Number(req.headers['x-offset']) !== j.offset || Number(req.headers['content-length']) !== length) throw fail('Thứ tự hoặc kích thước phần tải không khớp.');
            const data = await body(req, length);
            if (data.length !== length) throw fail('Phần video chưa đầy đủ.');
            let uploaded;
            try {
              uploaded = await fetcher(j.url, { method: 'PUT', redirect: 'error',
                headers: { 'Content-Type': j.mime, 'Content-Length': String(length),
                  'Content-Range': 'bytes ' + j.offset + '-' + (j.offset + length - 1) + '/' + j.size },
                body: data, signal: AbortSignal.timeout(120000) });
            } catch { j.failed = true; throw fail('Mất kết nối khi gửi TikTok. Kiểm tra trạng thái; không tự đăng lại.', 502); }
            if (uploaded.status !== (final ? 201 : 206)) {
              j.failed = true; throw fail('TikTok từ chối phần video (' + uploaded.status + '). Kiểm tra trạng thái.', 502);
            }
            j.offset += length; return json(res, 200, { uploaded: j.offset, complete: j.offset === j.size });
          } finally { j.lock = false; }
        }
        if (req.method === 'GET' && !match[2]) {
          const status = await api(s, 'post/publish/status/fetch/', { publish_id: j.publishId });
          return json(res, 200, status);
        }
      }
      throw fail('Không tìm thấy đường dẫn.', 404);
    } catch (e) {
      if (!res.headersSent) json(res, e.status || 500, { error: e.status ? e.message : 'Máy chủ không xử lý được yêu cầu. Thử lại hoặc kết nối lại.' });
      else res.end();
    }
  });
  server.on('close', () => clearInterval(timer));
  return server;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = createApp();
  app.listen(Number(process.env.PORT || 3000), process.env.HOST || '127.0.0.1', () => console.log('OSIN ready on port ' + (process.env.PORT || 3000)));
}
