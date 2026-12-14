# DSH 0.3 路由准入迁移：名片墙面板 403 修复

> 状态：已实施（2026-12-14）。背景：DSH 桌面端升级到 0.3.0-rc.1 后，名片墙面板打开是空的；`~/.dsh/business-cards/` 里的 32 张名片、聊天记录与「我的名片」都还在，宿主的 agent 工具（`business_contact_*`）能正常读写。

## 根因

DSH 0.3.0-rc.1 的 Connection 服务移除了 `requestRejection`（升级指南 `docs/upgrade-guide/v0.2.2-rc.2/connection-page-peer`：「使用 `admit` 替代 `requestRejection`」，同时 WebServer 路由默认 `auth: 'required'`）。插件 Host 半片的 `/business-cards/*` 路由开头仍调用自写的守卫：

```js
function rejectionOf(ctx, req) {
  const service = ctx.get('connection')
  if (typeof service?.requestRejection !== 'function') return 403
  return service.requestRejection({ headers: req.headers })
}
```

新版本里没有这个函数，守卫恒定返回 403，面板每次拉数据都收到 `{ ok: false, error: '未授权' }`，前端 `api()` 直接抛错，界面就是空的。数据层与 agent 工具不走 HTTP，所以不受影响。

## 改法

- 删除 `rejectionOf` 及其调用；`webServer.register` 显式声明 `auth: 'required'`。
- 准入交给 WebServer（0.3 起默认 `required`，Cookie 与来源检查在进 handler 前完成），保持与原来「必须登录」的语义一致。
- `package.json` 的 `engines.dsh` 由 `>=0.2.1-rc.5 <0.3.0` 改为 `^0.3.0-rc.1`。

## 验证

- `node --test test/*.test.mjs`：53 项全过（`test/host.test.mjs`、`test/me-host.test.mjs`、`test/chat-recovery.test.mjs` 里残留的 `connection: { requestRejection }` 替身已无人读取，属测试夹具噪音）。
- `node --check src/host.js` 通过。
- 重启 DSH 桌面端后打开名片墙，确认名片、聊天、「我的名片」都回来了（用户侧确认项）。

## 风险

- 只在 DSH 0.3.0-rc.1 上验证；0.2.x 不再声明支持。
- 面板接口的 POST 仍保留 `sec-fetch-site` 与 `content-type` 检查，未改动。
- 同批还有 `dsh-color-task-board` 做了相同修复；`dsh-knowledge-studio`、`dsh-media-desk` 待处理。
