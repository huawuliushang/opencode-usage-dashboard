import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import { config, log, ROOT } from './config.js';
import { closeDb, getState } from './db/index.js';
import { authInfo, parseBasicHeader, verifyCredentials } from './auth.js';
import { createRateLimiter } from './rate-limit.js';
import { registerApi } from './routes/api.js';
import { startScheduler, stopScheduler } from './sync/engine.js';

const WEB_DIR = path.join(ROOT, 'web');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function etagFor(stat) {
  return `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
}

function etagMatches(header, etag) {
  if (!header) return false;
  const opaque = etag.replace(/^W\//, '');
  return header.split(',').some((raw) => {
    const tag = raw.trim();
    return tag === '*' || tag.replace(/^W\//, '') === opaque;
  });
}

if (Boolean(config.tlsCertFile) !== Boolean(config.tlsKeyFile)) {
  throw new Error('TLS_CERT_FILE 和 TLS_KEY_FILE 必须同时配置');
}

const tls = config.tlsCertFile
  ? { cert: fs.readFileSync(config.tlsCertFile), key: fs.readFileSync(config.tlsKeyFile) }
  : null;

const app = Fastify({
  logger: false,
  bodyLimit: 1024 * 1024,
  ...(tls ? { https: tls } : {}),
});

const authFailures = createRateLimiter({ windowMs: 5 * 60_000, max: 20 });
const writeLimiter = createRateLimiter({ windowMs: 60_000, max: 60 });

const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

app.addHook('onSend', async (req, reply, payload) => {
  reply.header('x-content-type-options', 'nosniff');
  reply.header('x-frame-options', 'DENY');
  reply.header('referrer-policy', 'no-referrer');
  reply.header('permissions-policy', 'geolocation=(), microphone=(), camera=()');
  reply.header('content-security-policy', CSP);
  if (req.url.startsWith('/api/')) reply.header('cache-control', 'no-store');
  if (req.protocol === 'https' || req.headers['x-forwarded-proto'] === 'https') {
    reply.header('strict-transport-security', 'max-age=31536000');
  }
  return payload;
});

// 全局登录校验（HTTP Basic Auth），保护页面与所有 API
app.addHook('onRequest', async (req, reply) => {
  if (!authInfo().enabled) return;

  if (req.url === '/logout') {
    reply.header('www-authenticate', 'Basic realm="opencode-usage", charset="UTF-8"');
    reply.header('cache-control', 'no-store');
    return reply.code(401).type('text/html; charset=utf-8').send(
      '<meta charset="utf-8"><h1>已退出</h1><p>关闭浏览器后重新打开，或刷新页面重新输入账号密码。</p>',
    );
  }

  const credentials = parseBasicHeader(req.headers.authorization);
  if (credentials && verifyCredentials(credentials.user, credentials.password)) {
    authFailures.reset(String(req.ip || 'unknown'));
    return;
  }

  const limit = authFailures.hit(String(req.ip || 'unknown'));
  reply.header('cache-control', 'no-store');
  if (!limit.allowed) {
    reply.header('retry-after', String(limit.retryAfter));
    if (req.url.startsWith('/api/')) {
      return reply.code(429).send({ error: 'too many failed login attempts' });
    }
    return reply.code(429).type('text/html; charset=utf-8').send(
      '<meta charset="utf-8"><title>尝试过多</title><div style="font-family:sans-serif;padding:40px">' +
        '<h1>429 尝试过多</h1><p>请稍后再试。</p></div>',
    );
  }

  reply.header('www-authenticate', 'Basic realm="opencode-usage", charset="UTF-8"');
  if (req.url.startsWith('/api/')) {
    return reply.code(401).send({ error: 'unauthorized' });
  }
  return reply.code(401).type('text/html; charset=utf-8').send(
    '<meta charset="utf-8"><title>需要登录</title><div style="font-family:sans-serif;padding:40px">' +
      '<h1>401 需要登录</h1><p>这个页面受密码保护，请输入用户名和密码。</p></div>',
  );
});

// 所有写请求要求同源头 + 自定义请求头，降低 CSRF 风险
app.addHook('onRequest', async (req, reply) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;

  const limit = writeLimiter.hit(String(req.ip || 'unknown'));
  if (!limit.allowed) {
    reply.header('retry-after', String(limit.retryAfter));
    return reply.code(429).send({ error: 'too many write requests' });
  }

  if (req.headers['x-opencode-usage'] !== '1') {
    return reply.code(403).send({ error: 'forbidden' });
  }

  const origin = req.headers.origin;
  if (origin) {
    let originHost;
    try {
      originHost = new URL(origin).host;
    } catch {
      originHost = null;
    }
    if (!originHost || originHost !== req.headers.host) {
      return reply.code(403).send({ error: 'invalid origin' });
    }
  }
});

function registerStatic() {
  app.get('/*', async (req, reply) => {
    const wildcard = req.params['*'] || '';
    if (wildcard.startsWith('api/')) return reply.code(404).send({ error: 'not found' });

    const safePath = wildcard.replace(/\\/g, '/').replace(/\.\./g, '');
    let filePath = path.join(WEB_DIR, safePath || 'index.html');
    if (!filePath.startsWith(WEB_DIR)) filePath = path.join(WEB_DIR, 'index.html');

    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      if (path.extname(safePath)) return reply.code(404).send({ error: 'not found' });
      filePath = path.join(WEB_DIR, 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    const stat = fs.statSync(filePath);
    const etag = etagFor(stat);
    const lastModified = new Date(Math.floor(stat.mtimeMs / 1000) * 1000).toUTCString();

    reply.header('content-type', MIME[ext] || 'application/octet-stream');
    reply.header('etag', etag);
    reply.header('last-modified', lastModified);

    const revalidate = ['.html', '.js', '.css', '.mjs'].includes(ext);
    reply.header('cache-control', revalidate ? 'no-cache' : 'public, max-age=86400');

    const ifNoneMatch = req.headers['if-none-match'];
    const ifModifiedSince = req.headers['if-modified-since'];
    let fresh = etagMatches(ifNoneMatch, etag);
    if (!fresh && !ifNoneMatch && ifModifiedSince) {
      const since = Date.parse(ifModifiedSince);
      fresh = Number.isFinite(since) && Math.floor(stat.mtimeMs / 1000) * 1000 <= since;
    }
    if (fresh) return reply.code(304).send();

    return reply.send(fs.createReadStream(filePath));
  });
}

async function main() {
  const loopback = ['127.0.0.1', '::1', 'localhost'].includes(config.host);
  if (!tls && !loopback && !config.allowInsecureRemote) {
    throw new Error(
      '监听非本机地址必须启用 TLS（TLS_CERT_FILE / TLS_KEY_FILE）；如确需明文暴露，设置 ALLOW_INSECURE_REMOTE=true',
    );
  }
  if (!tls && !loopback) {
    log('警告: 正在以明文 HTTP 监听非本机地址，Basic Auth 凭据可能被窃听');
  }

  await registerApi(app);
  registerStatic();

  await app.listen({ host: config.host, port: config.port });
  log(`服务已启动: ${tls ? 'https' : 'http'}://${config.host}:${config.port}`);
  log(`数据库: ${config.dbPath}`);
  log(`Cookie 文件: ${config.cookieFile} (${getState('auth_status', 'unknown')})`);
  const info = authInfo();
  if (info.enabled) {
    log(`页面登录: 已开启（用户名 ${info.user}，来源 ${info.source}）`);
  } else {
    log('页面登录: 已关闭（AUTH_ENABLED=false，不建议在可被访问的网络中使用）');
  }

  startScheduler();
}

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`收到 ${signal}，正在退出...`);
  stopScheduler();
  try {
    await app.close();
  } catch {
    // ignore
  }
  closeDb();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

main().catch((err) => {
  console.error('启动失败:', err);
  process.exit(1);
});
