/**
 * @fileoverview 微信开放平台 code 换取 access_token 工具
 *
 * 从 module/login_openplat.js 中抽出，供登录与绑定验证（v_type=18）共用。
 * 走微信官方接口 api.weixin.qq.com/sns/oauth2/access_token，
 * appid/secret 随平台（标准版/概念版）自动切换，取自 util/config.json。
 *
 * @module util/wx_openplat
 * @requires axios
 */

const axios = require('axios');
const { wx_appid, wx_lite_appid, wx_secret, wx_lite_secret, isLite, resolveProxy } = require('./index');

const appid = isLite ? wx_lite_appid : wx_appid;
const secret = isLite ? wx_lite_secret : wx_secret;

/**
 * 用微信 OAuth code 换取 openid 与 access_token
 * @param {string} code - 微信授权回调返回的 code（扫码登录 wx_code 亦可）
 * @returns {Promise<{openid: string, access_token: string}>}
 */
const wxCodeToAccessToken = async (code) => {
  const resp = await axios({
    url: 'https://api.weixin.qq.com/sns/oauth2/access_token',
    method: 'POST',
    params: { secret, appid, code, grant_type: 'authorization_code' },
    proxy: resolveProxy() || false,
  });

  const data = resp.data || {};
  if (!data.access_token || !data.openid) {
    const err = new Error(`微信 code 换取 access_token 失败: ${JSON.stringify(data)}`);
    err.body = data;
    throw err;
  }
  return { openid: data.openid, access_token: data.access_token };
};

module.exports = { wx_appid: appid, wxCodeToAccessToken };