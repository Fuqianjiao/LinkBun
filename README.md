# LinkBun

> 一个网址，一枚刚出炉的水彩面包。

**LinkBun** 是一个融合手账票根美学与水彩干画笔烘焙图鉴风的个人网址工具箱（单文件纯前端网页，离线开箱即用，支持 **Cloudflare Workers + KV** 多端云端实时同步）。

## 画风与特色

- **水彩干画笔烘焙图鉴**：参考 `bakery-abstract-editorial` 风格，内置 **28 款**透明底水彩烘焙插画（涵盖面包欧包、酥皮点心、蛋糕甜点、亚洲轻食四大分组）与 1 台同画风复古水彩面包机，支持分类筛选与随机抽款。
- **配置即烘焙**：在复古水彩面包机旁输入网址、挑选面包造型与 3 档火候（浅烤 / 金黄 / 焦香），压下烤杆即可观看水彩面胚入炉慢焙、暖晕热气升腾与出炉弹跳（附可开关的清脆“叮！”提示音）。
- **点击画框直达网站**：下方以奶油点阵手账与象牙方格图鉴陈列所有面包，点击任意画框直接新标签页打开对应网址。
- **计划面板（时间轴 + DIY 贴纸 + 滴答清单官方 MCP 双向同步）**：融合 Atelier Hour 手账计划页与苹果日历/Muse 风时间轴（`06:00–23:00`），支持拖拽待办到时间轴排期、拉伸改时长、自由摆放 28 款水彩烘焙贴纸/便签文字/上传图片贴纸，并通过 Cloudflare Worker 直连滴答清单官方 Streamable HTTP MCP（`https://mcp.dida365.com`，复用与 DidaFloat 相同的 API 口令）实现拉取、新建、勾选完成与日程时间双向同步。
- **Cloudflare Workers + KV 云端双向同步**：Mac 与 Windows 填写同一个 Worker 地址和访问口令，即可自动拉取与防抖推送，带乐观锁防双机冲突覆盖，口令仅存本地浏览器与 Cloudflare KV/Secret，不进代码仓库。
- **完整本地工具箱管理**：支持置顶星标、回炉编辑、删除撤销、拖拽排序、自定义货架分类、关键词搜索、4 套纸张 × 4 套织物外衬换肤、`localStorage` 自动持久化以及 JSON 一键导入/导出备份。

---

## 快速开始

### 1. 在线直接使用（Cloudflare Workers 同源一体化部署）
- **线上地址**：`https://linkbun.fuqianjiao.workers.dev`
- 打开页面后，点击左侧底部 **「云端同步」**：
  - Worker 接口地址已自动识别为当前域名 `https://linkbun.fuqianjiao.workers.dev`；
  - 仅需在 Mac 与 Windows 浏览器中各填入一次同步口令，点 **「保存并智能同步」**，之后所有烘焙的新面包、编辑、拖拽排序都会自动同步到云端 Cloudflare KV。
- **本地离线使用**：也可直接双击 `index.html` 在本地打开（填好 Worker 地址与口令后同样可与线上互通）。

---

### 2. 线上前端更新（不影响已保存的云端书签数据）

线上站点页面存储在 `LINKBUN_KV` 的 `linkbun:site:html` 键中，用户书签数据独立存储在 `linkbun:state:v1` 键中。后续修改 `index.html` 后，只需执行以下命令即可热更新线上页面：

```bash
curl -X PUT "https://linkbun.fuqianjiao.workers.dev/api/site" \
  -H "Authorization: Bearer <你的同步口令>" \
  -H "Content-Type: text/html; charset=utf-8" \
  --data-binary "@index.html"
```

---

### 3. 自部署到自己的 Cloudflare Workers + KV

```bash
cd worker
# 1. 登录 Cloudflare
npx wrangler login

# 2. 创建 KV 命名空间，把返回的 id 填入 worker/wrangler.toml
npx wrangler kv namespace create LINKBUN_KV

# 3. 设置加密同步口令（不会写入文件）
npx wrangler secret put SYNC_SECRET

# 4. 部署 Worker
npx wrangler deploy
```

> 安全提示：同步口令仅保存在 Cloudflare Encrypted Secret 与你本机浏览器 `localStorage` 中，请勿将其写入 `wrangler.toml` 或任何提交到公开仓库的文件中。
