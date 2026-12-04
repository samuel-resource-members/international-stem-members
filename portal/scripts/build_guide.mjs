import {mkdirSync,readFileSync,writeFileSync,copyFileSync} from 'node:fs';
import {marked} from 'marked';

const origin='https://stem-member-library.xpartara.workers.dev';
mkdirSync(new URL('../dist',import.meta.url),{recursive:true});
const markdown=readFileSync(new URL('../public/guide.md',import.meta.url),'utf8');
const guide=marked.parse(markdown,{async:false});
writeFileSync(new URL('../dist/guide.md',import.meta.url),markdown);
copyFileSync(new URL('../public/ai.txt',import.meta.url),new URL('../dist/ai.txt',import.meta.url));
writeFileSync(new URL('../dist/guide.html',import.meta.url),`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>会员使用指南 · 国际课程与竞赛题库</title><link rel="icon" href="/favicon.svg"><link rel="stylesheet" href="/portal.css"><link rel="alternate" type="text/markdown" href="/guide.md"><link rel="describedby" href="/llms.txt"></head>
<body><header class="site-top"><a href="/" class="wordmark"><span class="book-mark" aria-hidden="true">▥</span> 国际课程与竞赛题库</a><nav><a href="/guide" aria-current="page">使用指南</a><a href="/">会员入口</a></nav></header><main class="page guide"><article class="panel">${guide}</article><p><a href="/guide.md">阅读纯文本指南</a> · <a href="/">进入会员题库</a></p></main></body></html>\n`);
writeFileSync(new URL('../dist/llms.txt',import.meta.url),`# 国际课程与竞赛题库

> 数学、物理、化学与生物会员题库。AI 使用会员密钥读取课程、年份、试卷和文件清单，并按需下载；不要克隆仓库，不要把密钥写进网址。

公开教材与分类目录目前仍可免登录浏览。会员网站的题目检索和账户服务需 GitHub 登录。批量下载还可以使用可停用的会员密钥。

## 使用入口

- [给 AI 的接口说明](${origin}/ai.txt): 会员密钥、dry-run、按课程或年份或单个文件下载。
- [会员使用指南](${origin}/guide.md): 开通步骤、密钥和原有 GitHub 下载命令。
- [网页使用指南](${origin}/guide): 无需执行 JavaScript 即可阅读。
- [会员入口](${origin}/): 使用本人 GitHub 账号登录并激活。
- [公开教材与讲义](https://github.com/samuel-resource-members/international-stem-members/blob/main/catalog/books.md): 选择课程并直接下载 PDF。
`);
