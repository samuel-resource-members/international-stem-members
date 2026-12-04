# 仓库与 Release 改为私有之前

这一步还不能做。当前仓库和 `resources` Release 仍应保持公开，直到下面的检查都完成。本文件只说明顺序，不包含令牌，也不要求现在修改 GitHub 或 Cloudflare 的设置。

会员网站现有的 GitHub 登录和激活码继续可用。新的会员密钥接口与旧流程并存。确认老师的 AI 能用密钥下载之后，再决定是否关闭仓库邀请。

## 必须先完成

1. 合并并部署本仓库 `portal/` 的新版本。线上 Worker 名称是 `stem-member-library`，源码就在本仓库的 `portal/`，不是其他仓库。
2. 在部署机器上执行 `npm ci`、`npm run build` 和 `npm test`。构建会生成 `dist/ai-index.json`。这个目录只含路径、大小和 SHA-256，不含文件正文，也不要提交到 Git。
3. 把 D1 迁移 `portal/migrations/0005-access-keys.sql` 应用到远程库 `stem-member-portal`。迁移只新增表，不改登录和激活码表。
4. 先部署 `stem-member-resource-reader`，再部署 `stem-member-library`。资源 Worker 会新增按 ZIP 成员读取的内部路由；主站在它之后才调用该路由。
5. 由仓库管理员在 GitHub 创建一只只读令牌，权限仅限本仓库的 Contents 读。用 `wrangler secret put` 写入资源 Worker 的 `GITHUB_READ_TOKEN`。不要把令牌发在聊天、工单或源码里。旧的 `RESOURCE_GITHUB_TOKEN` 可以暂时留着，代码只在新变量为空时才使用它。
6. 用一把测试会员密钥请求 `/api/v1/plan?course=AMC8&year=2024`，确认返回文件数和字节数；再下载一个小 PDF，核对 `X-Content-SHA256`。然后在账户页停用这把密钥，确认同一请求变为拒绝。
7. 告诉老师改用网站地址加会员密钥，并让他们的脚本先 dry-run。公开的 GitHub 教材链接在仓库改为私有后会失效，不能当作迁移后的下载方式。

## 部署时要用的绑定和变量

主站 `portal/wrangler.jsonc`：

| 名称 | 类型 | 作用 |
| --- | --- | --- |
| `DB` | 已有 D1 `stem-member-portal` | 会员、激活码、密钥哈希、每日用量 |
| `ASSETS` | 已有静态资源 | 页面、指南，以及仅登录后接口可读的 `ai-index.json` |
| `RESOURCES` | 已有 Service `stem-member-resource-reader` | 用只读令牌访问 Release |
| `REPOSITORY_ACCESS` | 已有 Service | 原有仓库邀请，密钥接口不依赖它 |
| `SUBMISSIONS` | 已有 R2 | 原有投稿，与密钥无关 |
| `MEMBER_DAILY_BYTE_CAP` | 普通变量，默认 `536870912` | 每把密钥每个 UTC 日的下载字节上限 |
| `MEMBER_BUNDLE_BYTE_CAP` | 普通变量，默认 `16777216` | 单次课程/年份打包上限 |
| `MEMBER_RATE_PER_MINUTE` | 普通变量，默认 `60` | 每把密钥每分钟请求数 |
| `AI_FIXTURES` | 普通变量，生产必须是 `0` | 仅本机测试使用假 ZIP |

不需要新建 KV。密钥和用量都在现有 D1。

资源 Worker `portal/wrangler.resources.jsonc`：

| 名称 | 类型 | 作用 |
| --- | --- | --- |
| `GITHUB_READ_TOKEN` | Secret | 读取私有仓库 Release 的只读 GitHub 令牌 |
| `RESOURCE_GITHUB_TOKEN` | 已有 Secret | 未设置新令牌时的后备，可在确认新令牌可用后删除 |
| `RESOURCE_UPSTREAM` | 不要在生产设置 | 代码只接受 `http://127.0.0.1` 或 `localhost`，给本地假服务用 |

`MEMBER_GITHUB_APP_KEY`、`GITHUB_CLIENT_SECRET` 和 `BETTER_AUTH_SECRET` 仍只放在 Cloudflare，继续服务于原来的登录和仓库邀请。

## 建议的部署命令

在 `portal/` 目录执行。把令牌粘贴进 `wrangler secret put` 的提示，不要写进 shell 历史可以保留的脚本。

```sh
npm ci
npm run build
npm test
npx wrangler d1 migrations apply stem-member-portal --remote
npx wrangler secret put GITHUB_READ_TOKEN --config wrangler.resources.jsonc
npx wrangler deploy --config wrangler.resources.jsonc
npx wrangler deploy
```

`stem-member-repository-access` 这次没有行为变化，可以不重新部署。

## 回滚

1. `npx wrangler rollback` 回退主站，再用 `npx wrangler rollback --config wrangler.resources.jsonc` 回退资源 Worker。先回退主站会让新下载接口消失，旧的整包下载和 GitHub 登录仍走原来的路由。
2. 新增的 D1 表可以留着。只有在确定不保留任何会员密钥时，才手动执行 `DROP TABLE access_key_usage; DROP TABLE access_keys;`。不要回滚更早的迁移。
3. 删除 `GITHUB_READ_TOKEN` 之前，确认资源 Worker 已回退到仍读取 `RESOURCE_GITHUB_TOKEN` 的版本，否则旧下载也会失败。
4. 若仓库已经改成私有，回滚代码不能让未持有令牌的访问恢复。所以要先在公开状态下验证新接口，再改可见性。

## 改为私有之后会失效的东西

- `catalog/books.md` 和 raw GitHub 链接上的免登录教材下载。
- 只克隆仓库、不带会员密钥的 `member_download.py`。
- 依赖公开 Release URL 的外部书签。会员密钥接口改为通过资源 Worker 取分片，不需要这些 URL。

仓库改为私有之后，部署仍要从有权限的检出构建 `ai-index.json`。题目或分片更新后需要重新构建并部署，接口才会看到新清单。
