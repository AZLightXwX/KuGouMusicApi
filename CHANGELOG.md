# CHANGELOG

本文件记录 KuGouMusicApi 的全部重要变更，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.0.0/)，版本管理遵循语义化版本。

---

## [1.7.0] - 2026-12-08

### 主题：SSA 二次验证（20028）全流程闭环 —— 新增 v_type=16/18（绑定 QQ/微信扫码授权）

本期围绕「接口返回 20028 需要验证」做了一整套能力建设。核心结论来自两处权威静态分析：

- **官方 Android 客户端**（jadx 反编译 `KugouPlayer_201_1_V20.8.8_arm64.apk`）：验证由 H5 页托管，成功后原请求必须携带 `VerifyData` 头重试（`com/kugou/common/useraccount/s.java` 的 SsaDelegate）。
- **官方 H5 验证页**（`h5.kugou.com/apps/verify/dist` 的 `app.js` bundle）：`apiService.verify_user_info` 的完整请求结构（明文字段 + AES/RSA 信封 + Cookie 式 `verify_data`）。

**一句话总结本期最重要的认知：`/verify/user/info` 返回成功 ≠ 业务接口放行；必须再用提交时构造的票据（`verify_data`）构造 `VerifyData` 请求头，重试原请求。** 此前项目（及多数衍生项目）只实现了前半段，这是「验证成功但接口仍 20028」的根因。

### Added（新增）

#### 1. `module/verify_user_info.js`：补齐 v_type 分支（对齐官方 H5 结构）

- **v_type=16（绑定 QQ）**：明文字段 `openid`、`third_appid`（默认随平台 `205141`/`101706348`）、`verify_data`（Cookie 式授权串 `qq_openid=X;qq_token=Y;qq_clientid=205141`）、`sessionid`；`access_token`、`token` 进入 AES+RSA 信封（`params`/`pk`）。
- **v_type=18（绑定微信）**：`openid`/`access_token` 固定 `-`（官方客户端亦如此，服务端以 `third_code` 核对 `extinfo.pid_36` 指向的微信）；`third_code` 必须进信封；`verify_data` 为 `wechat_openid=-;wechat_token=-;wechat_appid=wx79f2c4418704b4f8;wechat_code=<code>`。
- **v_type=22/34（活体/人脸）**：明确拒绝并返回 `VERIFY_NOT_SUPPORTED`（需人工参与，不盲写参数）。
- **票据回传**：响应对象与响应体新增 `verifyData`（提交时构造的授权串）与 `verifyDataHeader`（构造好的 `VerifyData` 头值），供调用方重试使用。
- 导出 `buildVerifyDataHeader(verifyData, vde)`：`vde=1` 时输出 `params=AES;pk=RSA({clienttime_ms,key})` 双层封装，`vde=0` 原文透传。
- 既有 `v_type=23/32` 分支保持不变。

> 历史包袱：早期版本把 16/18 的凭证塞进 `verifycode` JSON 字符串，服务端不识别 → `20010 参数错误`。现已按 H5 bundle 实证结构重写。

#### 2. `module/verify_session.js`（新）：编程式验证会话

`api.verify_session(options)` 工厂（遵循 `module/*.js` 的 `(params, useAxios)` 约定，库模式自动注册为 `api.verify_session`）：

- **状态机**：20028 触发 → `get_verify_info` → 按 v_type 收集凭证 → `verify_user_info` 提交 → 原请求带 `VerifyData` 头自动重试。
- **触发判定**：显式 `error_code=20028/34139`，或**无 error_code 但响应带 `ssa-code` 头**（实测官方风控以头为准，login 的拒绝体里没有 error_code）。
- **v_type_list 多验证方式**：get_verify_info 返回 `[32,18]` 时支持自选（`runVerify(eventid, {vType:18})`），不在列表内会报错；`vde` 从 info 落账（提交响应仅在显式携带时才覆盖，修复了被覆盖为 0 的 bug）。
- **内置二维码授权通道**（默认，也可注入自定义 provider 覆盖）：
  - **QQ**：`/login/qq/qr/create` 渲染 PNG → 串行轮询 `/login/qq/qr/check?...&login=false` → 扫码成功直接拿 `openid/access_token`（**不消耗为酷狗登录**）。
  - **微信**：`/login/wx/create` → 串行长轮询 `/login/wx/check?uuid=` → 确认后 `wx_code` → `api.weixin.qq.com` 兑换（`util/wx_openplat.js`）。
  - 支持外部 UI 自行扫码后 `supplyQQ({openid, access_token})` / `supplyWX({code})` 回填，与内置轮询竞速。
- **错误分类**：`30710/30761/30762/30763/30764/34264` 抛 `VerifyBindError`（带 code，可对照绑定冲突文案）。
- `session.request(module, params)`：自动完成「验证 + 带头重试」闭环，票据可从 `getState()` 读取（`verifyData`/`verifyDataHeader`/`sessionid`/`vTypeList`）。
- `sidEdt` 选项：`'auto'`（默认，复用 `generateSimulate`）/`'none'`/自定义函数。
- 非标准模块标记 `__verifyFactory`：`server.js` 跳过路由注册、`main.js` 透传标记。

#### 3. `module/verify_header.js`（新）：VerifyData 头构造助手

`GET /verify/header?verify_data=<授权串>&vde=1` → 返回 `{verifyData, vde, VerifyData}`。解决手动流（curl/Reqable/页面）构造重试头的问题；缺参返回 502 明确报错。

#### 4. `public/verifySlide.html`：独立验证页支持 16/18 全流程

- **v_type=16**：生成 QQ 二维码（PNG base64）、串行自适应轮询、扫码成功自动提交；保留 openid/access_token 手动回填通道。
- **v_type=18**：生成微信二维码（JPEG + qrcodeurl）、串行长轮询、确认后自动提交 `third_code`。
- **v_type_list 选择器**：服务端下发多种验证方式时渲染切换（短信/微信扫码等），提交时用自选类型。
- **`?force_vtype=16|18|23|32` 调试参数**：拿不到对应类型真实 eventid 时逐分支演示。
- **验证结果处理**：绑定冲突错误码中文文案；成功后面板展示 `VerifyData` 头值 + 一键复制（手动流重试的关键）。
- **`wx_errcode` 语义化**：408=等待扫码、402=已扫码待确认、403=被拒绝、404=已失效/被消费（不终止，继续轮询）。
- **降级容错**：`fingerprint.js` 加载失败（404/被隐私扩展拦截）时不再整体崩溃——扫码流程不依赖 sid/edt 可继续，23/32 给出可操作提示。
- **串行自调度轮询**（详见 Fixed 第 3 条）：`setTimeout` 递归 + 在途锁，杜绝重叠长连接；自适应间隔兜底。

#### 5. 文档与类型

- `docs/README.md`：验证码章节重写（v_type 全表与载荷结构、多验证方式、两阶段验证与 `VerifyData` 重试机制、网页验证页用法、轮询机制、**衍生项目改造清单 A/B/C/D**）。
- `interface.d.ts`：`VerifyVType`、`VerifyCtx`/`VerifyProviders`/`VerifySessionOptions`/`VerifySession`/`VerifySessionEvent` 全套类型；`VerifyUserInfoParams` 补 16/18 字段；新增 `verify_session`、`verify_header` 导出声明。
- `package.json`：`npm test`（`node --test`，无新增依赖）。

### Changed（修改）

| 文件 | 改动 | 原因 |
|---|---|---|
| `module/login_openplat.js` | 微信 code 兑换抽到 `util/wx_openplat.js`（`wxCodeToAccessToken`）共用 | 登录与绑定验证（18）需要同一兑换逻辑，消重 |
| `module/login_qq_qr_check.js` | 新增 `login=false` 轮询模式：扫码成功原样返回 `openid/access_token`，**不触发登录** | v_type=16 需要原始凭证；消耗授权会导致验证途中授权被用掉 |
| `module/login_wx_check.js` | `uuid → wx_code` 缓存（TTL 5 分钟，上限 1000 条） | 微信长连接确认事件只推给一个连接，其余得 404；缓存保证任何连接拿到 code 后同 uuid 后续轮询可复得 |
| `util/request.js` | 新增 `verifyData`/`verifyDataVde`/`verifyDataHeader` 选项 → 注入 `VerifyData` 请求头（vde=1 自动 AES+RSA 封装） | 第二阶段「带头重试」的传输基础，对齐 APK SsaDelegate.getHeaders() |
| `server.js` | ① `__verifyFactory` 模块跳过路由注册；② 路由工厂透传客户端 `VerifyData`/`verify-data` 请求头；③ 动态端点排除 2 分钟缓存（`noCachePaths`，用 `req.originalUrl` 判断） | ① 工厂模块不是 HTTP handler；② 手动流重试头此前被路由层丢弃；③ 轮询响应被缓存导致确认后仍收 408 |
| `main.js` | 库模式包装器透传 `__verifyFactory` 标记 | 便于调用方识别非标准模块 |
| `public/login_captcha_simulate.html` | fingerprint.js 守卫 + 入口缺失提示 | 与 verifySlide 同款潜在崩溃 |

### Fixed（实测中定位并修复的问题）

按排查顺序，全部来自真实网络/服务级验证：

1. **`call(Promise)` 误用**：多处把模块执行的 Promise 当 config 传给请求工厂（`call(getVerifyInfo(...))`），mock 下静默、真实下参数错乱。改为把工厂注入模块。
2. **`verifySlide.html:397 fingerprint is not defined`**：页面裸解构兄弟脚本全局，`fingerprint.js` 加载失败即整体崩溃。改为守卫 + 降级（扫码流程不依赖 sid/edt）。
3. **微信扫码确认后丢 code（404 vs 405）**：`setInterval(async…)` 在长连接阻塞期间叠加多个在途请求，确认事件（405+wx_code）只推给一个连接、其余得 404，先到的 404 终止了轮询 → code 丢失。修复：串行自调度轮询（在途锁）+ 服务端 `login_wx_check` code 缓存 + 404 不终止。**并且排查出“后续连接 2-4ms 瞬时返回”实为服务端缓存命中所致**（见第 6 条）。
4. **v_type=16/18 提交 `20010 参数错误`**：载荷结构不对（缺 `sessionid`、`third_code` 未入信封、无 `verify_data` 授权串）。按官方 H5 bundle 实证结构重写后通过。
5. **`vde` 被覆盖**：提交响应无 `vde` 时把 info 下发的 `vde=1` 冲掉。改为「以 info 为准，响应仅在显式携带时覆盖」。
6. **轮询变慢（约 70 次/2 分钟）**：`apicache` 缓存 key 为 `hostname+URL`，`/login/wx/check?uuid=X` 的 408 响应被缓存 2 分钟，后续请求全部命中缓存。修复：动态端点排除缓存。**坑点**：Express 的 `app.use(route, handler)` 会在进入 handler 后把 `req.url` 改写为 `/`，故判断必须用 `req.originalUrl`，否则首个响应仍会被缓存（已用 debug 日志复现后修复）。
7. **手动流重试永远 20028**：`server.js` 路由层不透传客户端请求头，Reqable/curl 发送的 `VerifyData` 到不了酷狗。修复：路由工厂透传 `verifydata` 头。
8. 附带清理：PowerShell 编码误写坏的中文注释、误建垃圾文件、遗留 node 进程与端口占用。

### Security（安全相关）

- 无新增依赖；令牌/`access_token` 仅经内存上下文与既有 `crypto-js`/`node-forge` 信封传输，不落盘、不打日志。
- `wx_secret`/`qq_appid` 仍随 `util/config.json` 分发（既有状态），文档已提示合规风险；自建 appid 可在 `util/config.json` 替换。

### 测试（`npm test`，20 用例全绿）

- `test/verify_session.test.js`：16/18 提交结构（明文/信封/授权串/sessionid）、23/32 回归、v_type_list 自选与越界拒绝、`request()` 自动验证 + VerifyData 重试、绑定冲突 `VerifyBindError`、`api.verify_session` 工厂导出、vde=1 头封装。
- `test/login_wx_check.test.js`：确认后先 404 再查仍能从缓存拿回 code、等待态不写缓存、不同 uuid 缓存不污染。
- `test/request_verifydata.test.js`（本地捕获服务器）：`verifyDataHeader` 原样透传、vde=1 自动 `params/pk` 封装、vde=0 原文透传、无票据不带头。

### 实测记录（真实网络，2026-12-08）

| 项目 | 结果 |
|---|---|
| 登录触发 20028 | ✓ eventid 来自 `ssa-code` 响应头（body 无 error_code） |
| `get_verify_info` | ✓ 真实返回 `v_type`/`v_type_list`/`sessionid`/`partnerid_map`/`extinfo.pid_36`/`vde` |
| QQ 二维码 | ✓ 真实创建（有效 PNG 264×264）、真实轮询 `wait` |
| 微信二维码 | ✓ 真实创建（uuid + 46KB JPEG + url）、真实长连接 ~15s 返回 408 |
| 微信 code 兑换 | ✓ 真实命中 `api.weixin.qq.com`（假 code 返回 40029） |
| v_type=18 提交 | ✓ 真实返回业务错误码（36001 eventid 过期 / 36024 类型不匹配），证明载荷被服务端受理 |
| **v_type=18 验证 + VerifyData 重试登录** | ✓ **登录成功，返回令牌与安全参数（全链路闭环）** |

### 已知边界与后续

- **v_type=22/34（活体/人脸）**：未实现（需人工参与），提交返回 `VERIFY_NOT_SUPPORTED`。
- **`verify_data` 服务端语义**：以提交时构造的授权串为重试票据（与官方 H5 `b=e.verify_data` 一致），但不同验证方式下服务端是否回传其他票据字段仍以抓包为准；`verifyDataHook` 逃生门保留。
- **vde 封装编码**：`params`（hex AES）与 `pk`（hex RSA，`clienttime_ms` 字段）与仓库既有 23/32 信封同源，已被 18 的提交与最终重试实证接受。
- **QQ 授权**：服务端无法独立完成 OAuth（官方用腾讯 SDK scope "all"），必须走二维码或外部 provider——与既有 `login_qq.js` 约定一致。
- **发布事项**：本 changelog 对应 1.7.0，`package.json` 版本号待发布时统一 bump。

### 升级提示（给 Fork/衍生项目）

1. 验证是**两阶段**：提交 + 带头重试，缺一不可。
2. 上报载荷必须：`sessionid` 透传、`third_code/access_token/token` 入信封、`verify_data` 用 Cookie 式授权串。
3. 触发判定认 `ssa-code` 响应头；轮询/验证端点禁止缓存；轮询必须串行。
4. 详细清单见 `docs/README.md`「衍生项目改造清单」。