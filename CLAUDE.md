# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目概览

这是一个**无构建步骤**的单页应用：基于 Bangumi 数据的 Galgame 评分两两挑战游戏。整个前端（HTML、CSS、浏览器端 JavaScript）全部内联在 `index.html` 一个文件里，数据由 `data/galgame_*.json` 静态托管，OAuth 与封面代理通过 Vercel/Netlify 函数完成。

## 常用命令

所有命令都在 PowerShell 中执行（仓库的脚本以 `.ps1` 形式提供）。

```powershell
# 本地静态预览（访问 http://localhost:8000；/api/* 函数不会运行）
python -m http.server 8000

# 刷新 data/galgame_*.json（抓取 bangumi.tv 列表 + 调用 v0 API 补全）
.\scripts\fetch-galgame-data.ps1

# 常用参数
.\scripts\fetch-galgame-data.ps1 -MaxPages 5
.\scripts\fetch-galgame-data.ps1 -DelayMs 500 -ApiConcurrency 4
.\scripts\fetch-galgame-data.ps1 -SkipHydrate

# 临时使用 Bangumi token 抓数据（不要提交 token）
$env:BANGUMI_TOKEN="你的 token"; .\scripts\fetch-galgame-data.ps1

# 语法检查（仓库无测试框架，CI 也只能靠 node --check）
node --check scripts\fetch-galgame-data.mjs
Get-ChildItem api, netlify\functions -Filter *.js -Recurse | % { node --check $_.FullName }

# 完整测试 OAuth/封面代理需要 Vercel/Netlify CLI
vercel dev          # 或
netlify dev
```

修改后无自动化测试，必须手动验证：页面能加载 `data/galgame_list.json`、候选池数量正常、筛选项生效、点击卡片可判题、控制台无非预期错误。修改 OAuth/封面代理时验证 `/api/bgm-oauth-start`、`/api/bangumi-authorize`、`/api/bgm-me`、`/api/bgm-cover?id=...`。

## 架构要点

### 双部署目标：api/ 与 netlify/functions/ 是同源镜像

`api/` 是 Vercel 风格 handler `(req, res) => ...`，`netlify/functions/` 是 Netlify 风格 handler `event => { statusCode, body, isBase64Encoded }`。**两边各自实现一份**同名函数（`bgm-oauth-start`、`bangumi-authorize`、`bgm-me`、`bgm-cover`），且各自的 `_bgm-auth.js` 是平台专属副本（Netlify 版本读 `event.headers.cookie`，Vercel 版本读 `req.headers.cookie`）。

**改任何一个函数都要同步改另一边**，否则会出现某个平台行为偏差。`netlify.toml` 通过 `[[redirects]]` 把 `/api/*` 显式转发到 `/.netlify/functions/*`，Vercel 则自动按文件路径暴露 `api/*`。

### OAuth 与封面代理流程

前端**永远不接触** Bangumi access token。流程：

1. 用户点 `/api/bgm-oauth-start` → 函数生成 state cookie 并 302 到 `bgm.tv/oauth/authorize`。
2. Bangumi 回调 `/api/bangumi-authorize?code=...&state=...` → 函数用 `BANGUMI_APPID`+`BANGUMI_APPSEC` 换 token，把 `bgm_access_token`、`bgm_user_id` 写为 `HttpOnly; Secure; SameSite=Lax` cookie。
3. 前端只调用 `/api/bgm-me`（读身份）和 `/api/bgm-cover?id=subjectId`（封面代理）。
4. `bgm-cover` 优先用 `process.env.BANGUMI_TOKEN`（部署方全局兜底），否则用 cookie 里的 token；统一返回 `Cache-Control: public, max-age=86400, s-maxage=604800`，意味着任何用户/部署 token 拿到的封面都会被 CDN 公开缓存——**项目把封面视作公开资源**，不要把它当作私有数据保护。

### 数据来源与抓取脚本

`scripts/fetch-galgame-data.mjs` 是两阶段抓取：

1. **列表阶段**：用正则解析 `https://bangumi.tv/game/browser/Galgame` 每一页的 HTML，提取 `subject id`/`title`/`score`/`vote_count`/`rank`/`info`。
2. **补全阶段**（hydrate）：对每个 id 调 `https://api.bgm.tv/v0/subjects/{id}`，写入 `data/galgame_details_cache.json`（**不提交**），最终合并出 `data/galgame_list.json` 和 `data/galgame_meta.json`。

`-SkipHydrate` 跳过补全只刷列表；`-MaxPages` 限制抓取页数；并发由 `-ApiConcurrency` 控制。

### 前端单文件结构（index.html）

整个游戏逻辑（候选池筛选、两两 PK、连击/机会/限时模式、音效、OAuth 登录态）都在 `index.html` 内部 `<script>` 中。修改时**保持单文件、无构建工具**的风格——不要拆分模块、不要引入打包器。封面 URL 走 `/api/bgm-cover?id=...`，所以无论是否登录都通过函数代理（保证未登录用户看不到 NSFW 封面，登录后才能看到）。

## 编码约定

- HTML 属性小写；CSS 自定义属性 `--name`；JavaScript `camelCase`；缩进 **2 空格**。
- 数据文件命名 `lowercase_with_underscore.json`。
- 注释用**中文**，且只解释复杂逻辑或非显而易见的限制。
- 提交信息用**简短英文祈使句**（参考历史：`Add click sounds`、`Tighten year-range filter`）。

## 不要提交的文件

`.gitignore` 已覆盖：`.env*`、`.dev.vars*`、`.wrangler/`、`data/galgame_details_cache.json`、`data/_tmp_galgame_test*.json`、`bangumi-oauth-nsfw-reference.md`、`DEPLOYMENT.md`、`AGENTS.md`、`_redirects`。注意 `DEPLOYMENT.md` 和 `AGENTS.md` 虽然在仓库工作树里存在（作为本地参考），但已被忽略，不要试图把它们重新加入版本控制。

## 环境变量

部署平台必须配置：`BANGUMI_APPID`、`BANGUMI_APPSEC`、`BANGUMI_REDIRECT_URI`（必须与 Bangumi 应用后台回调地址**完全一致**）。可选：`BANGUMI_TOKEN`（部署方全局兜底，配置后封面代理会优先用它）。这些值**只**应配置在部署平台环境变量里，不要写入 `index.html`、数据文件或文档。
