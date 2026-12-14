# dsh-business-agent 文档

DSH 侧栏插件「人脉助手」：私人商业人脉名片墙 +「我的名片」个人档案。功能、安装与使用见 [README.md](../README.md)。

## 项目结构

```text
src/            Host 半片：本地档案读写、面板接口 /business-cards/*、研究写回、agent 工具
client/         浏览器半片：名片墙、详情、我的名片、会话、i18n
dist/           构建产物 dist/client.js（esbuild 打包 client/，React 由宿主提供）
locale/         插件管理页里的标题与描述
docs/           本目录
  screenshots/  README 用的截图
  plans/        方案与修复记录（YYYY-MM-<主题>.md）
cordis.patch.yml bundle patch，插入 business-cards 这一行
```

## 文档

| 文档 | 内容 |
|---|---|
| [plans/2026-12-dsh-03-route-auth.md](plans/2026-12-dsh-03-route-auth.md) | DSH 0.3 移除 `connection.requestRejection` 后，名片墙面板接口 403 的根因、改法与验证 |
| [screenshots/wall.png](screenshots/wall.png) | 名片墙截图 |
| [screenshots/chat.png](screenshots/chat.png) | 详情页截图（左档案 / 右 DSH 会话） |
