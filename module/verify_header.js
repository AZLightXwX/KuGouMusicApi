/**
 * @fileoverview SSA 验证票据构造（VerifyData 头）
 *
 * 背景：/verify/user/info 返回成功≠业务接口放行。官方客户端（SsaDelegate）在验证成功后，
 * 会用提交时使用的 verify_data 构造 VerifyData 头，随原业务请求重试：
 *   vde=0：头值即 verify_data 原文（Cookie 式授权串）
 *   vde=1：params=AES(verify_data);pk=RSA({clienttime_ms,key}) 双层封装
 * 本模块把该构造过程暴露为 HTTP 助手，便于页面/命令行手动流使用。
 *
 * GET /verify/header?verify_data=wechat_openid=-;...&vde=1
 * -> { status:1, data:{ verifyData, VerifyData } }
 */
const { buildVerifyDataHeader } = require('./verify_user_info');

module.exports = (params, useAxios) => {
  const answer = { status: 500, body: {}, cookie: [] };
  return new Promise((resolve, reject) => {
    const verifyData = params?.verify_data || '';
    const vde = Number(params?.vde || 0);
    if (!verifyData) {
      answer.status = 502;
      answer.body = { status: 0, msg: '缺少 verify_data（验证提交时使用/回传的授权串）' };
      reject(answer);
      return;
    }
    answer.status = 200;
    answer.body = {
      status: 1,
      data: {
        verifyData,
        vde,
        VerifyData: buildVerifyDataHeader(verifyData, vde),
      },
    };
    resolve(answer);
  });
};