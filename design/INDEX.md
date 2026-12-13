# 界面设计稿索引

## 页面

| 文件 | 用途 | 状态 |
| --- | --- | --- |
| `bots-ui.html` | Bots 界面与 DSH 底部切换入口总览（对齐 DS-Bot 视觉体系） | 已确认 |
| `avatar-studio.html` | `dk-avatar/v1` 3D SDF 动态头像规范实验室与实时蓝图编排台 | 已实现 |

状态：草稿 / 已确认 / 已实现。

## 交互规范要点

- `avatar-studio.html` 加载 `./kit/tokens.css` 与编译产物 `./kit/avatar-runtime.js`（由 `npm run build` 生成）。
- 支持浅色/深色主题切换、3 档动效控制（`off` / `subtle` / `expressive`）、6 款原创 3D SDF 角色（`pebble`、`sprout`、`radar`、`cloud`、`lantern`、`acorn`）、11 态动作矩阵、`20/24/36/60px` 尺寸对比以及在线编辑自定义 `AvatarBlueprint` JSON。
