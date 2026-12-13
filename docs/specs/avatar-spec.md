# `dk-avatar/v1` 3D SDF Dynamic Bot Avatar Specification

Status: accepted (`dk-dsh-bots` UI & Avatar Foundation)

本规范定义了 `dk-dsh-bots` 的动态角色头像协议与实时渲染管线。设计目标是：**延续 DS-Bot 无边框扁平纯色剪影 + 圆润微胶囊表情眼的柔和质感，同时以声明式 `AvatarBlueprint` 蓝图解耦几何造型与动态状态机**，让开发者与 AI 代理可以按统一标准自由设计任意原创 Bot 角色，而不必为每个新角色手写动画代码或关键帧素材。

---

## 1. 核心设计原则

1. **原创与去重**：所有内置及扩展角色必须为原创几何造型，严禁复制第三方品牌标识或 DS-Bot 鲸鱼剪影。
2. **真 3D 体积，扁平纯色表现**：所有动态角色均从 3D 有符号距离场（SDF）提取 Surface Nets 网格，在每帧 3D 姿态变换后通过 Marching Triangles 提取视平面外轮廓（`nz = 0` 边界环），再按 **Non-Zero Winding Rule**（`evenodd` / `nonzero` 兼容闭合路径）直接填充纯色。这样即使在转头、歪头、鼓起、跳跃或 360° 旋风旋转时，剪影依旧干净无锯齿，且支持空心孔洞结构（如 `lantern` 顶部提环）。
3. **跨主题双态墨色（Dual Ink）**：每个角色色系 `Ink` 同时定义 `light` 与 `dark` 两套高对比填充色及内部纹理透明度；深色模式下按主机主题自适应（通过 `--dsw-alias-*` / `--dkb-*` 变量继承）。
4. **表情统一，个性自由**：表情层由系统统一驱动（平滑眨眼、柔和上下眼睑、微笑/休息圆头弧线），确保同一侧栏下不同 Bot 气质协调；特殊角色可通过 `customFace` 回调叠加自定义高光、天线灯或腮红，但不破坏整体克制感。
5. **18px 可读性与克制微动效**：在 `20–24px` 列表行尺寸中，必须通过躯干倾斜、高度弹跳、收缩或旋转姿态直观区分状态；常规状态偏航严格限制在 `±5°` 以内（`rest`、`celebrating`、点击升级 `twirl` 等特殊动作除外）。

---

## 2. `AvatarBlueprint` 声明式蓝图格式

```ts
export interface AvatarBlueprint {
  spec: 'dk-avatar/v1'
  id: string                    // 全局唯一标识符，如 'pebble' | 'lantern'
  label: string                 // 人类可读名称，如 '鹅卵石' | '小提灯'
  defaultInk: string            // 默认色板键（'teal' | 'slate' | 'moss' | 'amber' | 'violet' | 'coral'）
  cell?: number                 // SDF 网格步长（默认 0.10 ~ 0.13）
  bound?: number                // SDF 采样包围盒半径（默认 1.45）
  eyeScale?: number             // 眼部整体缩放倍率（默认 1.0，范围 0.65..1.5）

  // 二选一（也可并存）：声明式原语树 或 自定义连续距离场函数
  primitives?: SdfPrimitiveNode[]
  sdf?: (p: [number, number, number]) => number

  // 可选：贴合表面的内部高光/条纹/装饰片（受 3D 旋转与背面遮挡控制）
  decals?: DecalSpec[]

  // 左右眼在局部 3D 模型空间内的理想锚点与基准方向
  eyes: {
    left: [number, number, number]
    right: [number, number, number]
    rayDir?: [number, number, number] // 默认 [0, 0, 1]，从眼心朝外射线贴合表面
    maxRadiusRatio?: number           // 默认 0.88，避免目光越过剪影边缘
  }

  // 可选：表情重绘/叠加钩子
  customFace?: (ctx: CustomFaceContext) => void

  // 可选：静态图兜底模式（当无法构造 3D SDF 时由 flatTransform 自动驱动呼吸/眨眼/倾斜）
  imageUrl?: string
}
```

### 2.1 `SdfPrimitiveNode` 声明式原语与布尔运算

按顺序求值并折叠进当前场值 `d`：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `shape` | `'sphere' \| 'ellipsoid' \| 'capsule' \| 'roundCone' \| 'roundBox' \| 'torus'` | 原语类型 |
| `op` | `'union' \| 'smoothUnion' \| 'subtract' \| 'smoothSubtract' \| 'intersect'` | 与前方结果的组合方式（首节点默认 `'union'`） |
| `k` | `number` | 平滑过渡半径（`smoothUnion` / `smoothSubtract` 使用，默认 `0.12`） |
| `at` | `[number, number, number]` | 平移中心（本地单位大约在 `[-1, 1]` 之间） |
| `rot` | `[number, number, number]` | 局部欧拉旋转角（弧度：`[rx, ry, rz]`） |
| `params` | `object` | 形状参数：见下表 |

各原语 `params` 参数约定：

- `sphere`: `{ r: number }`
- `ellipsoid`: `{ rx: number, ry: number, rz: number }`
- `capsule`: `{ a: [x,y,z], b: [x,y,z], r: number }` 或 `{ h: number, r: number }`
- `roundCone`: `{ a?: [x,y,z], b?: [x,y,z], r1: number, r2: number, h?: number }`
- `roundBox`: `{ size: [hx, hy, hz], r: number }`
- `torus`: `{ major: number, minor: number }`（环面默认位于 XY 平面，可通过 `rot` 调整为顶部提环或天线环）

### 2.2 `DecalSpec` 内部表面贴片

用于在纯色剪影内部提供轻量结构层次（如微弱肚皮反光或星点印记，仅在面向观察者一侧绘制）：

```ts
export interface DecalSpec {
  kind: 'ellipse' | 'capsule' | 'dot'
  at: [number, number, number]
  size: [number, number]
  rot?: number
  alpha?: number       // 默认 0.16..0.24（叠加白色或深墨色柔和层）
  tone?: 'light' | 'ink'
}
```

### 2.3 静态图兜底 (`imageUrl`)

当蓝图包含 `imageUrl` 且未定义 `sdf`/`primitives` 时，引擎自动回退到 `flatTransform` 管线：围绕图像中心执行 CSS/Canvas 弹性缩放、呼吸、低幅倾斜与点击弹跳，保留状态颜色提示点以外的整套交互节拍，同时不破坏列表与抽屉布局对齐。

---

## 3. 统一表情层与眼部骨骼

### 3.1 12 种规范表情 + 3 种微瞬态表情

- **规范表情（12 项）**：`neutral`, `wide`, `surprised`, `focus`, `think`, `curious`, `content`, `sleepy`, `worried`, `determined`, `happy`, `asleep`
- **交互/瞬态补充（3 项）**：`wink`, `peek`, `dizzy`

### 3.2 混合与眨眼规则

1. **双层图形模型**：
   - `capsule`：由上下微弧形圆角眼睑裁切出的垂直胶囊形，两枚胶囊表情之间支持逐参数线性/弹性插值（如 `neutral -> focus -> sleepy`）。
   - `stroke`：圆端二次贝塞尔弧线或交叉线（如 `happy`、`asleep`、`dizzy`）；从胶囊切换至弧线或反之时，自动通过一次快速眨眼完成视觉遮罩与替换。
2. **表面贴合与 16 向安全注视范围**：
   - 蓝图初始化阶段沿模型法线向外部射线投射左右眼基座点，并测试周围 16 个极角方向的网格表面偏移量；所有跟随鼠标的目光偏移均夹紧于该安全边界内，保证眼神不会漂移到角色轮廓之外。
   - 当某侧眼睛随角色转动至侧面/背面，法线 `nz <= 0.08` 时自动淡出并隐藏；侧转时按透视投影收窄横向宽度 `w * max(0.32, nz)`，形成立体感。

---

## 4. Bot 11 态动作语言

| 状态 ID | 触发语义 | 核心姿态/动作特征 | 表情 |
| --- | --- | --- | --- |
| `resting` | 长时间无操作（30s+）或静置休眠 | 低垂蹲坐、缓慢微呼吸 | `asleep`（`poke` 可偷睁 `peek`） |
| `idle` | 就绪待命 | 温和呼吸起伏、随机眨眼、偶发轻点头 | `neutral` / `content` |
| `listening` | 正在关注用户输入/聚焦对话 | 前倾微抬头、响应目光追踪 | `wide` |
| `thinking` | 深度推理/方案规划 | 慢速轻摇摆、小幅仰头沉思 | `think` |
| `working` | 执行读写/测试等任务流 | 节律性前倾工作弹动 | `focus` |
| `calling` | 调用外部工具/子代理 | 单侧微微探身关注结果 | `curious` |
| `speaking` | 流式回复中 | 跟随语音/输出节拍的轻快微弹跳 | `content` / `happy` |
| `waiting` | 等待人类确认（如冻存参数审批） | 警觉抬升、略显担忧的轻晃 | `worried` |
| `completed` | 任务收口完成 | 满足上扬后平稳回落 | `happy` |
| `error` | 异常或探针/工具失败 | 轻颤抖后微缩回正 | `worried` / `dizzy` |
| `celebrating` | 重大里程碑完成 | 雀跃弹跳与开心眨眼 | `happy` |

### 4.1 交互反馈等级

- **`gaze`**：悬停/移动指针时，双眼与头部在 `±5°` 安全角内轻柔跟随；每个 Bot 依据自身 `id` 派生确定性相位种子，因此同框多个 Bot 不会机械同步眨眼或同频晃动。
- **`pet`**：指针平滑抚摸头像区域会触发愉悦压扁与微仰（趋近 `happy` / `content` 态）。
- **`poke`**：快速连续点击依次升级反应：
  - 第 1 次：惊喜弹跳（`surprised`）+ 360° 轻巧旋转（`twirl`）
  - 第 2 次：俏皮眨眼（`wink`）或大步跳跃
  - 第 3 次+：连续炫技 720° 旋风旋转并触发小型彩色礼花粒子（受 `reducedMotion` 与动效等级约束）

---

## 5. 尺寸档位、动效等级与性能预算

| 尺寸档位 | 适用位置 | 动效策略 |
| --- | --- | --- |
| `micro` (`<= 16px`) | 灵动岛通知副角标等超小位 | 静态或仅轻呼吸，隐藏过细线条 |
| `row` (`20–24px`) | 左侧栏 Bot 列表、对话顶栏胶囊 | 呼吸 + 眨眼 + 躯干清晰姿态，低网格密度 |
| `card` (`36–64px`) | Main Bot Hero Tile、右栏抽屉头部 | 完整 3D SDF 轮廓、目光追踪、表情插值与点击反馈 |
| `studio` (`>= 96px`) | `avatar-studio.html` 调试台与新建角色预览 | 全分辨率网格（`cell <= 0.10`）、可开启自由交互试玩 |

### 5.1 三档动效与无障碍策略

- `off`：零动画与 zero-RAF 占用，仅静态渲染标准帧（系统 `prefers-reduced-motion: reduce` 自动强制降级到此安全表现并冻结连续摇摆/旋转）。
- `subtle`：保留呼吸、自然眨眼与温和悬停注视，禁用高幅弹跳与礼花粒子。
- `expressive`（默认）：启用完整弹簧物理、交互升级与 3D 旋风动作。

所有活跃 `BotAvatar` 共享全局**单 `requestAnimationFrame` 时钟**，并受 `IntersectionObserver`（仅视口内渲染）与 `document.visibilityState`（切后台暂停）门控；最后一个组件卸载时自动注销所有事件监听与定时器。

---

## 6. 内置 6 款原创 3D SDF 角色一览

1. `pebble`（**鹅卵石 · Default Main Bot**）：温润略扁的鹅卵石底座 + 饱满双耳弧顶 + 左上微妙光泽贴片，稳重且亲和。
2. `sprout`（**新芽**）：圆润水滴主干 + 顶部两片柔和舒展的嫩叶，富有探索与研究感。
3. `radar`（**小雷达**）：方圆倒角胶囊机身 + 顶部短天线条与小巧球冠，敏捷机械风。
4. `cloud`（**小云朵**）：三枚平滑融球构成的松软云团体，温柔安静，适合写作与笔记助手。
5. `lantern`（**小提灯**）：圆润灯笼躯干 + 顶部通过布尔差集形成的**真实镂空圆环提手**，用于重点演示 Marching Triangles 空心孔洞与 Non-Zero 填充能力。
6. `acorn`（**小橡果**）：圆腹果体 + 平滑圆顶果帽 + 微短果蒂，适合仓库巡检与守望角色。

---

## 7. 3 分钟新增自定义角色模板

在业务代码或 `design/avatar-studio.html` 蓝图编辑器中，只需定义一个符合 `dk-avatar/v1` 的 JSON / JS 对象并调用 `registerAvatarBlueprint(blueprint)` 即可立即获得全套 11 态动画、3D 转头与表情系统：

```js
export const myCompassBlueprint = {
  spec: 'dk-avatar/v1',
  id: 'compass-bot',
  label: '指南针',
  defaultInk: 'amber',
  cell: 0.11,
  bound: 1.45,
  eyeScale: 1.0,
  primitives: [
    { shape: 'ellipsoid', op: 'union', at: [0, -0.06, 0], params: { rx: 0.72, ry: 0.64, rz: 0.56 } },
    { shape: 'roundCone', op: 'smoothUnion', k: 0.14, at: [0, 0.58, 0], params: { r1: 0.24, r2: 0.08, h: 0.34 } },
    { shape: 'torus', op: 'union', at: [0, 0.88, 0], params: { major: 0.16, minor: 0.055 } },
  ],
  decals: [
    { kind: 'ellipse', at: [0.18, -0.22, 0.52], size: [0.22, 0.11], rot: -0.25, tone: 'light', alpha: 0.22 },
  ],
  eyes: {
    left: [-0.22, -0.02, 0.56],
    right: [0.22, -0.02, 0.56],
  },
}
```
