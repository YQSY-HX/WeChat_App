const { randomUUID } = require('node:crypto');
const { BusinessError, fail, isRecord } = require('./errors');

async function readBody(req, limit = 65536) {
  // 提前拒绝过大的请求，并继续排空输入，避免销毁连接导致客户端收不到 413。
  if (Number(req.headers['content-length']) > limit) {
    req.resume();
    fail('请求内容过大', 413);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      fail('请求内容过大', 413);
    }
    chunks.push(chunk);
  }
  let data;
  try {
    data = size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  } catch {
    fail('请求JSON格式不正确', 400, 'INVALID_JSON');
  }
  if (!isRecord(data)) fail('请求应为JSON对象', 400, 'INVALID_JSON');
  return data;
}

// 只允许业务异常向页面提供文案和变更明细。日志通过请求编号关联，避免输出 URL、凭证和顾客资料。
function handler(route, log = console.error) {
  return async (req, res) => {
    const requestId = randomUUID();
    function send(status, data) {
      const json = JSON.stringify(data);
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Request-Id': requestId,
      });
      res.end(json);
    }
    try {
      const path = URL.parse(req.url, 'http://localhost')?.pathname;
      if (!path) fail('请求地址错误');
      await route(req, path, send);
    } catch (error) {
      if (res.headersSent || res.destroyed) return;
      if (error instanceof BusinessError) {
        return send(error.status, {
          error: error.message,
          code: error.code,
          changes: error.changes,
          requestId,
        });
      }
      log('Request failed', requestId);
      send(500, { error: '服务暂时不可用，请稍后重试', code: 'INTERNAL_ERROR', requestId });
    }
  };
}
module.exports = { readBody, handler };
