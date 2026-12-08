/**
 * @fileoverview 酷狗 SSA 二次验证会话模块（编程式调用入口）
 *
 * 将 20028 风控验证编排为一条可自动执行的流水线，对齐官方客户端
 * （H5 托管验证 + VerifyData 头重试）的行为：
 *
 *   发业务请求 ──20028──▶ get_verify_info 取 v_type
 *     ▶ 按 v_type 收集凭证（滑块票据/短信码/QQ 扫码凭证/微信扫码 code）
 *     ▶ verify_user_info 提交（v_type 16/18 为授权信息 JSON）
 *     ▶ 原请求携带 VerifyData 头重试
 *
 * QQ / 微信授权默认走仓库已有的二维码登录通道（login_qq_qr_create/check、
 * login_wx_create/check），开发者渲染二维码由用户扫码；也支持外部 UI
 * 自行扫码后通过 supplyQQ/supplyWX 回填凭证（与内置轮询竞速）。
 *
 * 用法：
 *   const api = require('kugoumusicapi');
 *   const session = api.verify_session({
 *     cookie: 'token=xxx;userid=xxx',
 *     onEvent: (e) => console.log(e.type, e),
 *   });
 *   const res = await session.request('user/detail', {});
 *
 * @module verify_session
 */

const getVerifyInfo = require('./get_verify_info');
const verifyUserInfo = require('./verify_user_info');
const captchaSent = require('./captcha_sent');
const loginQrCreate = require('./login_qq_qr_create');
const loginQrCheck = require('./login_qq_qr_check');
const wxQrCreate = require('./login_wx_create');
const wxQrCheck = require('./login_wx_check');

const { generateSimulate } = require('../util/generate_simulate');
const { generateWebGLHash } = require('../util/util');
const { wxCodeToAccessToken } = require('../util/wx_openplat');

/** 已知 v_type（与 issue #206 表格及官方客户端抓包对齐） */
const V_TYPE = {
  QQ: 16,
  WX: 18,
  SLIDE: 23,
  SMS: 32,
  LIVE: 22,
  FACE: 34,
};

/** 第三方绑定冲突错误码（官方客户端 rq3/a.java 文案） */
const BIND_ERROR_CODES = {
  30710: '绑定失败，该账号已绑定其他酷狗账号',
  30761: '已绑定当前酷狗账号',
  30762: '当前账号已经绑定过该第三方账号',
  30763: '解绑账号和之前绑定账号不一致',
  30764: '注册账号，不能解绑',
  34264: '存在绑定冲突（解绑后该账号将不能登录）',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isQrStatusDone = (status) => status === 'ok' || status === 'expired' || status === 'error';

/**
 * 轮询直到 isDone(result) 为真或超时
 * @param {string} label - 轮询标签（事件/错误信息用）
 * @param {() => Promise<any>} check
 * @param {(result: any) => boolean} isDone
 * @param {number} [timeout] - 超时毫秒
 * @param {number|(() => number)} [delay] - 轮询间隔毫秒或动态间隔函数（微信快照响应时退避）
 */
const pollUntil = async (label, check, isDone, timeout, delay) => {
  const deadline = Date.now() + timeout;
  const nextDelay = typeof delay === 'function' ? delay : () => delay || 2000;
  while (true) {
    const result = await check();
    if (isDone(result)) return result;
    if (Date.now() > deadline) throw new Error(`${label} 二维码等待超时，请重试`);
    await sleep(nextDelay());
  }
};

/**
 * 绑定冲突错误（可据此向用户展示引导文案）
 */
class VerifyBindError extends Error {
  constructor(code, body) {
    super(`绑定失败(${code}): ${BIND_ERROR_CODES[code] || '未知错误'}`);
    this.name = 'VerifyBindError';
    this.code = code;
    this.body = body;
  }
}

/**
 * 按错误码抛类型化错误（模块约定：reject {status, body}）
 * @param {{status: number, body: any}} err
 * @returns {never}
 */
const throwTyped = (err) => {
  const code = err?.body?.error_code ?? err?.body?.errcode ?? err?.body?.code;
  if (BIND_ERROR_CODES[code]) {
    const e = new VerifyBindError(code, err.body);
    e.status = err.status;
    throw e;
  }
  throw err;
};

const createVerifySession = (options, useAxios) => {
  const { cookie = {}, platid = 2, sidEdt = 'auto', qrPollInterval = 2000, qrTimeout = 120000, providers = {}, verifyDataHook = null, onEvent = null } = options || {};

  // 会话私有请求工厂：未注入时惰性加载 createRequest（与 main.js 一致，规避循环依赖）
  let _call = useAxios;
  const ensureCall = () => {
    if (!_call) {
      const { createRequest } = require('../util/request');
      _call = createRequest;
    }
    return _call;
  };
  // 重试窗口期注入器：为所有子请求附加 VerifyData 头（util/request.js 消费）
  let _retryCall = null;
  const call = (config) => (_retryCall ? _retryCall(config) : ensureCall()(config));

  const state = { eventid: '', sessionid: '', vType: -1, vTypeList: [], sid: '', edt: '', verifyData: '', verifyDataHeader: '', verifyDataVde: 0, attempts: 0 };

  const emit = (type, payload) => {
    if (typeof onEvent === 'function') {
      try {
        onEvent({ type, ...payload });
      } catch (e) {
        // 事件回调异常不应中断验证流程
      }
    }
  };

  /**
   * 生成 sid/edt 行为指纹（浏览器 WASM 的 Node 等价实现）
   */
  const makeSidEdt = () => {
    if (sidEdt === 'none') return { sid: '', edt: '' };
    if (typeof sidEdt === 'function') {
      const v = sidEdt() || {};
      return { sid: v.sid || '', edt: v.edt || '' };
    }
    const webglHash = cookie.KUGOU_API_WEBGL || generateWebGLHash();
    return generateSimulate(cookie.KUGOU_API_MID || '0', cookie.userid || '0', cookie.dfid || '0', webglHash);
  };

  /** QQ 二维码：创建 */
  const qqQrCreate = async () => {
    const res = await loginQrCreate({}, call);
    const body = res.body || {};
    emit('qq.qr.created', { qrcode: body.qrcode, qrsig: body.qrsig });
    return body;
  };

  /** QQ 二维码：轮询（login=false，只取授权凭证、不消耗为酷狗登录） */
  const qqQrCheck = async (ctx) => {
    const res = await loginQrCheck({ ...ctx, login: false, cookie: ctx.cookie || cookie }, call);
    return res.body || {};
  };

  /** 微信二维码：创建 */
  const wxQrCreateSession = async () => {
    const res = await wxQrCreate({}, call);
    const body = res.body || {};
    emit('wx.qr.created', { uuid: body.uuid, qrcode: body.qrcode, qrcodeurl: body.qrcode?.qrcodeurl || body.qrcodeurl });
    return body;
  };

  /** 微信二维码：轮询，扫码确认后兑换 openid/access_token */
  const wxQrPoll = async (uuid) => {
    const res = await wxQrCheck({ uuid }, call);
    const body = res.body || {};
    if (body?.wx_code) {
      const token = await wxCodeToAccessToken(body.wx_code);
      return { status: 'ok', ...token, third_code: body.wx_code };
    }
    return body;
  };

  // ---------- QQ：内置轮询 vs 外部回填（竞速） ----------
  let qqCancelled = false;
  let qqResolver = null;
  let qqSupplied = null;
  const supplyQQ = (creds) => {
    if (!creds?.openid || !creds?.access_token) throw new Error('supplyQQ 需要 { openid, access_token }');
    qqSupplied = creds;
    emit('qq.supplied', { openid: creds.openid });
    if (qqResolver) {
      const r = qqResolver;
      qqResolver = null;
      r(creds);
    }
  };
  const resolveQQ = async (ctx) => {
    if (typeof providers.qq === 'function') return providers.qq(ctx);
    if (qqSupplied) return qqSupplied;
    qqCancelled = false;
    const created = await qqQrCreate();
    if (!created?.qrsig || !created?.ptqrtoken) throw new Error('QQ 二维码创建失败，请检查代理/网络');
    emit('qq.qr', { qrcode: created.qrcode, qrsig: created.qrsig, ptqrtoken: created.ptqrtoken });
    const poll = pollUntil('QQ', () => qqQrCheck(created), (r) => isQrStatusDone(r.status), qrTimeout, qrPollInterval).catch((e) => {
      if (qqCancelled) return { status: 'cancelled' };
      throw e;
    });
    const manual = new Promise((resolve) => {
      qqResolver = resolve;
    });
    const race = await Promise.race([poll, manual]);
    qqCancelled = true; // 终止后台轮询
    if (race?.openid && race?.access_token) return race;
    if (race?.status === 'expired') throw new Error('QQ 二维码已失效，请重新发起');
    if (race?.status === 'error') throw new Error(race?.msg || 'QQ 授权失败');
    throw new Error('QQ 授权未完成');
  };

  // ---------- 微信：内置轮询 vs 外部回填（竞速） ----------
  let wxCancelled = false;
  let wxResolver = null;
  let wxSupplied = null;
  const supplyWX = async (creds) => {
    if (!creds?.code && !creds?.openid) throw new Error('supplyWX 需要 { code } 或 { openid, access_token }');
    let resolved = creds;
    if (creds.code) {
      const token = await wxCodeToAccessToken(creds.code);
      resolved = { ...token, third_code: creds.code };
    }
    wxSupplied = resolved;
    emit('wx.supplied', { openid: resolved.openid });
    if (wxResolver) {
      const r = wxResolver;
      wxResolver = null;
      r(resolved);
    }
  };
  const resolveWX = async (ctx) => {
    if (typeof providers.wx === 'function') return providers.wx(ctx);
    if (wxSupplied) return wxSupplied;
    wxCancelled = false;
    const created = await wxQrCreateSession();
    if (!created?.uuid) throw new Error('微信二维码创建失败，请检查代理/网络');
    emit('wx.qr', { uuid: created.uuid, qrcode: created.qrcode, qrcodeurl: created.qrcode?.qrcodeurl || created.qrcodeurl });
    // 微信 long-poll 首连接阻塞~15s，后续同 uuid 连接多为 2-4ms 瞬时快照；
    // 快照响应时退避到 qrPollInterval+1500s（上限 5s），阻塞响应（>=1s）时保持原间隔
    let wxLastCost = 0;
    const poll = pollUntil(
      'WX',
      async () => {
        const t0 = Date.now();
        const r = await wxQrPoll(created.uuid);
        wxLastCost = Date.now() - t0;
        return r;
      },
      (r) => isQrStatusDone(r.status),
      qrTimeout,
      () => (wxLastCost > 0 && wxLastCost < 1000 ? Math.min(qrPollInterval + 1500, 5000) : qrPollInterval)
    ).catch((e) => {
      if (wxCancelled) return { status: 'cancelled' };
      throw e;
    });
    const manual = new Promise((resolve) => {
      wxResolver = resolve;
    });
    const race = await Promise.race([poll, manual]);
    wxCancelled = true;
    if (race?.openid && race?.third_code) return race;
    if (race?.status === 'expired') throw new Error('微信二维码已失效，请重新发起');
    throw new Error('微信授权未完成');
  };

  /** v_type=32 前置步骤：发送手机验证码 */
  const sendSms = (mobile) => captchaSent({ mobile, cookie }, call);

  /**
   * 核心状态机：给定 eventid，完成 取信息→收集凭证→提交→落账 verifyData
   * @param {string} eventid - 验证事件 ID
   * @param {{vType?: number}} [opts] - 可选：强制指定 v_type（多验证方式时自选，需在 v_type_list 内）
   */
  const runVerify = async (eventid, opts = {}) => {
    state.eventid = eventid;
    state.attempts += 1;

    const info = await getVerifyInfo({ eventid, cookie, platid }, call);
    const data = info.body?.data || {};
    // 服务端可能下发多种验证方式：v_type 为默认项，v_type_list 为全部可选（如 [32, 18]）
    const vTypeList = Array.isArray(data.v_type_list) ? data.v_type_list.map(Number) : [];
    const defaultVType = Number(data.v_type ?? data.vType ?? info.body?.v_type ?? -1);
    const vType = opts?.vType != null ? Number(opts.vType) : defaultVType;
    if (vType < 0) throw new Error(`get_verify_info 未返回有效的 v_type: ${JSON.stringify(info.body).slice(0, 300)}`);
    if (vTypeList.length && !vTypeList.includes(vType)) {
      throw new Error(`v_type=${vType} 不在服务端支持的验证方式列表 [${vTypeList.join(',')}] 中，请从列表中选择`);
    }
    state.vType = vType;
    state.vTypeList = vTypeList;
    state.sessionid = data.sessionid || '';
    // vde 可能在 info 或提交响应中下发，任一为 1 即表示 verify_data 需 AES+RSA 封装
    if (data.vde != null) state.verifyDataVde = Number(data.vde) || 0;
    emit('verify.info', { eventid, vType, vTypeList, defaultVType, url: data.url || info.body?.url || '', partneridMap: data.partnerid_map });

    const ctx = { eventid, vType, sid: state.sid, edt: state.edt, cookie, data };
    let submitParams = { eventid, v_type: vType, platid, cookie };
    // sessionid/token/vde：官方 H5 验证页对所有类型都会带上（token 仅登录态）
    if (state.sessionid) submitParams.sessionid = state.sessionid;
    if (cookie.token) submitParams.token = cookie.token;
    if (state.verifyDataVde) submitParams.vde = state.verifyDataVde;
    const { sid, edt } = makeSidEdt();
    state.sid = sid;
    state.edt = edt;
    if (sid) submitParams.sid = sid;
    if (edt) submitParams.edt = edt;

    switch (vType) {
      case V_TYPE.SLIDE: {
        const resolver = providers.captcha;
        if (typeof resolver !== 'function') {
          throw new Error('v_type=23（滑块/点选）需要注入 providers.captcha(ctx) => { verifycode }，verifycode 形如 KGCodeTX|{ticket,randstr,txappid}');
        }
        submitParams = { ...submitParams, verifycode: (await resolver({ ...ctx, sid, edt })).verifycode };
        break;
      }
      case V_TYPE.SMS: {
        const resolver = providers.sms;
        if (typeof resolver !== 'function') {
          throw new Error('v_type=32（短信验证码）需要注入 providers.sms(ctx) => { code }，可先用 session.sendSms(mobile) 发码');
        }
        submitParams = { ...submitParams, verifycode: (await resolver({ ...ctx, sendSms })).code };
        break;
      }
      case V_TYPE.QQ: {
        const creds = await resolveQQ({ ...ctx, sid, edt });
        submitParams = { ...submitParams, openid: creds.openid, access_token: creds.access_token };
        break;
      }
      case V_TYPE.WX: {
        const creds = await resolveWX({ ...ctx, sid, edt });
        // 微信侧：openid/access_token 固定 '-'（官方客户端亦如此，服务端以 third_code 核对）
        submitParams = { ...submitParams, openid: '-', access_token: '-', third_code: creds.third_code || '' };
        break;
      }
      case V_TYPE.LIVE:
      case V_TYPE.FACE:
        throw new Error(`暂不支持 v_type=${vType}（活体/人脸需人工参与）`);
      default:
        throw new Error(`未知 v_type=${vType}，请提 issue 并附抓包`);
    }

    const hookData = typeof verifyDataHook === 'function' ? verifyDataHook({ ...ctx, info: info.body }) : null;
    if (hookData) submitParams = { ...submitParams, verify_data: hookData };

    emit('verify.submit', { eventid, vType });
    const result = await verifyUserInfo(submitParams, call);
    // 票据来源优先级：模块回传（提交时构造的授权串）> 响应 verify_data > codeDesc。
    // 关键：验证成功≠接口放行——原业务请求必须携带 VerifyData 头重试（官方客户端亦如此）。
    const rdata = result.body?.data || {};
    state.verifyData = result?.verifyData || rdata.verify_data || rdata.codeDesc || '';
    state.verifyDataHeader = result?.verifyDataHeader || '';
    if (rdata.vde != null) state.verifyDataVde = Number(rdata.vde) || 0;
    if (state.verifyData && !state.verifyDataHeader) {
      // 兜底：vde=1 时按客户端规则构造 params/pk 封装
      const { buildVerifyDataHeader } = require('./verify_user_info');
      state.verifyDataHeader = buildVerifyDataHeader(state.verifyData, state.verifyDataVde);
    }
    emit('verify.success', { eventid, vType, verifyData: state.verifyData, verifyDataHeader: state.verifyDataHeader, verifyDataVde: state.verifyDataVde });
    return result;
  };

  /**
   * 执行业务模块；命中 20028/34139 时自动进入验证流水线并以 VerifyData 头重试一次
   * @param {string|Function} module - 模块名（'user/detail'）或模块函数
   * @param {Record<string, any>} params
   */
  const request = async (module, params = {}) => {
    let fn = module;
    if (typeof module === 'string') {
      // 兼容两种写法：文件名 'user_detail' 与路由风格 'user/detail'
      if (!/^[a-z0-9_/]+$/.test(module)) throw new Error(`非法模块名: ${module}`);
      try {
        fn = require(`./${module}`);
      } catch (e) {
        if (e.code !== 'MODULE_NOT_FOUND') throw e;
        fn = require(`./${module.replace(/\//g, '_')}`);
      }
    }
    if (typeof fn !== 'function') throw new Error('module 必须为模块名或函数');

    const run = () => Promise.resolve(fn({ ...params, cookie: params.cookie || cookie }, call));

    let verified = false;
    try {
      return await run();
    } catch (err) {
      const code = err?.body?.error_code ?? err?.body?.errcode ?? err?.body?.code;
      const ssaCode = err?.body?.ssaCode || err?.headers?.['ssa-code'];
      // 触发条件：显式 20028/34139，或（无 error_code 但响应带 ssa-code 头——实测官方的风控信号以头为准）
      const needVerify = ssaCode && (code === 20028 || code === 34139 || code == null);
      if (needVerify && !verified) {
        verified = true;
        try {
          await runVerify(ssaCode);
        } catch (verifyErr) {
          throwTyped(verifyErr);
        }
        _retryCall = (config) => ensureCall()({ ...config, verifyDataHeader: state.verifyDataHeader, verifyData: state.verifyData, verifyDataVde: state.verifyDataVde });
        try {
          return await run();
        } finally {
          _retryCall = null;
        }
      }
      return throwTyped(err);
    }
  };

  return {
    V_TYPE,
    request,
    runVerify,
    sendSms,
    supplyQQ,
    supplyWX,
    qqQrCreate,
    wxQrCreate: wxQrCreateSession,
    getState: () => ({ ...state, cookie: undefined }),
  };
};

createVerifySession.__verifyFactory = true; // 非标准模块标记：server.js 跳过路由注册

module.exports = createVerifySession;