# LinkBun

> 一个网址，一枚刚出炉的水彩面包。

**LinkBun** 是一个融合手账票根美学与水彩干画笔烘焙图鉴风的个人网址工具箱（单文件纯前端网页，离线开箱即用，支持 **Cloudflare Workers + KV** 多端云端实时同步）。

## 画风与特色

- **水彩干画笔烘焙图鉴**：参考 `bakery-abstract-editorial` 风格，内置 8 款去底水彩烘焙插画（奶香吐司、椰蓉辫子包、法式可颂、抹茶千层、芋泥瑞士卷、紫薯蛋黄酥、乡村割口欧包、青提奶油蛋糕）与 1 台同画风复古水彩面包机。
- **配置即烘焙**：在复古水彩面包机旁输入网址、挑选面包造型与 3 档火候（浅烤 / 金黄 / 焦香），压下烤杆即可观看水彩面胚入炉慢焙、暖晕热气升腾与出炉弹跳（附可开关的清脆“叮！”提示音）。
- **点击画框直达网站**：下方以奶油点阵手账与象牙方格图鉴陈列所有面包，点击任意画框直接新标签页打开对应网址。
- **Cloudflare Workers + KV 云端双向同步**：Mac 与 Windows 填写同一个 Worker 地址和访问口令，即可自动拉取与防抖推送，带乐观锁防双机冲突覆盖，口令仅存本地浏览器不进代码仓库。
- **完整本地工具箱管理**：支持置顶星标、回炉编辑、删除撤销、拖拽排序、自定义货架分类、关键词搜索、4 套纸张 × 4 套织物外衬换肤、`localStorage` 自动持久化以及 JSON 一键导入/导出备份。

---

## 快速开始

### 1. 前端网页使用
- **本地使用**：直接双击 `index.html` 用浏览器打开即可。
- **GitHub Pages 在线访问**：进入仓库 **Settings → Pages** → **Deploy from a branch** → 选择 `main` 分支与 `/ (root)` 保存，稍候即可访问 `https://fuqianjiao.github.io/LinkBun/`。

---

### 2. 开启 Cloudflare Workers + KV 云端同步（3 分钟）

#### 方式 A：Cloudflare 网页后台部署（无需装命令行工具）
1. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/)。
2. 左侧进入 **Storage & Databases → KV**，点击 **Create a namespace**，名称填 `LINKBUN_KV`。
3. 左侧进入 **Compute (Workers) → Workers & Pages → Create → Create Worker**，名称填 `linkbun-sync` 并点击 **Deploy**。
4. 点击 **Edit code**，将本仓库 [worker/index.js](worker/index.js) 的全部代码粘贴覆盖，点击 **Deploy**。
5. 回到该 Worker 的 **Settings**：
   - 在 **Bindings → Add binding → KV namespace** 中：Variable name 填 `LINKBUN_KV`，选择刚才创建的 `LINKBUN_KV` 命名空间。
   - 在 **Variables and Secrets → Add** 中：Type 选 **Secret**，Variable name 填 `SYNC_SECRET`，Value 填你自己设定的同步口令（建议 12 位以上字母数字），点击保存部署。
6. 复制 Worker 域名（形如 `https://linkbun-sync.你的子域.workers.dev`），打开 LinkBun 左侧底部 **「云端同步」**，填入接口地址与口令，点 **「保存并智能同步」** 即可。

#### 方式 B：Wrangler CLI 部署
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
