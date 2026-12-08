const { cryptoAesEncrypt, cryptoRSAEncrypt, qq_appid, qq_lite_appid, wx_appid, wx_lite_appid, isLite } = require('../util');

/**
 * 构造验证类型不支持的拒绝响应
 * @param {number} vType - 验证类型
 * @returns {{status: number, body: {status: number, code: string, msg: string}}}
 */
const notSupported = (vType) => ({
  status: 502,
  body: {
    status: 0,
    code: 'VERIFY_NOT_SUPPORTED',
    msg: `暂不支持 v_type=${vType} 的验证提交（活体/人脸需人工参与，请等待后续实现）`,
  },
});

/**
 * 构造 VerifyData 重试探头的值（对齐官方客户端 SsaDelegate：vde=1 时 AES+RSA 双层封装）
 * @param {string} verifyData - 提交时使用的 verify_data（Cookie 式授权串）
 * @param {number} vde - get_verify_info 下发的加密标记
 * @returns {string} VerifyData 头值
 */
const buildVerifyDataHeader = (verifyData, vde) => {
  if (!verifyData) return '';
  if (Number(vde) !== 1) return String(verifyData);
  const encrypt = cryptoAesEncrypt(verifyData);
  const pk = cryptoRSAEncrypt({ clienttime_ms: Date.now(), key: encrypt.key }).toUpperCase();
  return `params=${encrypt.str};pk=${pk}`;
};

// 验证验证码数据
module.exports = (params, useAxios) => {
  const clienttime = Date.now();
  const v_type = Number(params?.v_type || 23);
  const userid = Number(params?.userid || params?.cookie?.userid || '0');
  const thirdAppidQQ = isLite ? qq_lite_appid : qq_appid;
  const thirdAppidWX = isLite ? wx_lite_appid : wx_appid;
  //
  let dataMap = {
    eventid: params?.eventid,
    userid,
    platid: params?.platid || 2,
    v_type,
    wasm: 1,
    i: '',
    sid: decodeURIComponent(params?.sid || ''),
    edt: decodeURIComponent(params?.edt || ''),
  };

  // 本次提交使用的 verify_data（Cookie 式授权串）。
  // 关键：验证成功后，原业务请求必须携带由它构造的 VerifyData 头重试才会被放行
  // （对齐官方客户端 SsaDelegate.getHeaders()）；此处回传给调用方以便重试使用。
  let verifyData = params?.verify_data || '';

  if (v_type === 23) {
    const encrypt = cryptoAesEncrypt({});
    dataMap = {
      ...dataMap,
      verifycode: decodeURIComponent(params?.verifycode || ''),
      pk: cryptoRSAEncrypt({ key: encrypt.key }),
      params: encrypt.str,
    };
  }

  if (v_type === 32) {
    const encrypt = cryptoAesEncrypt({ code: params?.verifycode || '' });
    dataMap = {
      ...dataMap,
      code: decodeURIComponent(params?.verifycode || ''),
      pk: cryptoRSAEncrypt({ key: encrypt.key }),
      params: encrypt.str,
    };
  }

  if (v_type === 16) {
    // 绑定 QQ（结构对齐官方 H5 验证页 app.js 的 apiService.verify_user_info）：
    // 明文：openid / third_appid / verify_data(Cookie 式授权串) / sessionid
    // 信封(AES+RSA)：access_token、token
    const openid = params?.openid || '';
    const access_token = params?.access_token || '';
    const token = params?.token || params?.cookie?.token || '';
    const thirdAppid = params?.third_appid || thirdAppidQQ;
    verifyData = verifyData || `qq_openid=${openid};qq_token=${access_token}${thirdAppid ? `;qq_clientid=${thirdAppid}` : ''}`;
    const secret = {};
    if (access_token) secret.access_token = access_token;
    if (token) secret.token = token;
    const encrypt = cryptoAesEncrypt(secret);
    dataMap = {
      ...dataMap,
      openid,
      third_appid: thirdAppid,
      verify_data: verifyData,
      ...(params?.sessionid ? { sessionid: params.sessionid } : {}),
      pk: cryptoRSAEncrypt({ key: encrypt.key }),
      params: encrypt.str,
    };
  }

  if (v_type === 18) {
    // 绑定微信：扫码只拿得到 code。openid/access_token 固定 '-'（官方客户端亦如此，
    // 服务端以 third_code 核对 extinfo.pid_36 指向的微信）；third_code 必须进加密信封。
    const openid = params?.openid || '-';
    const access_token = params?.access_token || '-';
    const thirdCode = params?.third_code || '';
    const token = params?.token || params?.cookie?.token || '';
    const thirdAppid = params?.third_appid || thirdAppidWX;
    verifyData = verifyData || `wechat_openid=${openid};wechat_token=${access_token};wechat_appid=${thirdAppid}${thirdCode ? `;wechat_code=${thirdCode}` : ''}`;
    const secret = { access_token };
    if (thirdCode) secret.third_code = thirdCode;
    if (token) secret.token = token;
    const encrypt = cryptoAesEncrypt(secret);
    dataMap = {
      ...dataMap,
      openid,
      third_appid: thirdAppid,
      verify_data: verifyData,
      ...(params?.sessionid ? { sessionid: params.sessionid } : {}),
      pk: cryptoRSAEncrypt({ key: encrypt.key }),
      params: encrypt.str,
    };
  }

  if (v_type === 22 || v_type === 34) {
    return Promise.reject(notSupported(v_type));
  }

  const request = useAxios({
    baseURL: 'https://verifyservice.kugou.com',
    url: '/v4/verify_user_info',
    encryptType: 'android',
    method: 'POST',
    data: dataMap,
    params: { clientver: 11510 },
    cookie: params?.cookie || {},
  });

  // 回传 verify_data 与 VerifyData 头构造值：验证成功≠放行，原请求须带该头重试
  return Promise.resolve(request).then((res) => {
    if (verifyData) {
      res.verifyData = verifyData;
      res.verifyDataHeader = buildVerifyDataHeader(verifyData, params?.vde);
      if (res.body && typeof res.body === 'object') res.body.verifyData = verifyData;
    }
    return res;
  });
};

module.exports.buildVerifyDataHeader = buildVerifyDataHeader;