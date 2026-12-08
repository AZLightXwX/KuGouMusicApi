const axios = require('axios');

/**
 * 微信扫码确认后的 wx_code 缓存（uuid -> code）
 *
 * 背景：long.open.weixin.qq.com 的长连接是「状态推送一次」语义——扫码确认后，
 * 405+wx_code 只发给当时在途的连接之一，其余/后续连接会拿到 404（已失效）。
 * 若调用方（页面 setInterval / 多端同时轮询）存在重叠请求，先到的 404 可能被
 * 当作终止信号，导致跟随其后的 405（带 code）被丢弃。
 * 此处对确认结果做短期缓存：任一连接拿到 code 后，同 uuid 的后续轮询仍可复得。
 */
const codeCache = new Map();
const CODE_CACHE_TTL = 5 * 60 * 1000; // 5 分钟

const cacheGet = (uuid) => {
  const hit = codeCache.get(uuid);
  if (!hit) return null;
  if (Date.now() - hit.ts > CODE_CACHE_TTL) {
    codeCache.delete(uuid);
    return null;
  }
  return hit.code;
};

const cacheSet = (uuid, code) => {
  codeCache.set(uuid, { code, ts: Date.now() });
  if (codeCache.size > 1000) {
    // 简单清理：_uuid 空间有限，超量时清最早的
    const first = codeCache.keys().next().value;
    codeCache.delete(first);
  }
};

module.exports = (params, useAxios) => {
  const answer = { status: 500, body: {}, cookie: [] };
  return new Promise(async (resolve, reject) => {
    try {
      const uuid = params?.uuid || '';

      // 优先返回缓存中的确认结果（405 已被消费过也能复得）
      const cached = cacheGet(uuid);
      if (cached) {
        answer.status = 200;
        answer.body = { wx_errcode: 405, wx_code: cached };
        resolve(answer);
        return;
      }

      const resp = await axios({
        url: `https://long.open.weixin.qq.com/connect/l/qrconnect?f=json&uuid=${uuid}`,
      });

      const body = resp.data || {};
      // 405=已确认（带 code）；个别节点直接 405 无 code 时也缓存标记
      if (body?.wx_code) {
        cacheSet(uuid, body.wx_code);
      }

      answer.status = 200;
      answer.body = body;
      resolve(answer);
    } catch (err) {
      answer.status = 502;
      answer.body = { status: 0, msg: err };
      reject(answer);
    }
  });
};