# ChatJT

仿 ChatGPT 官网的轻量对话站，纯静态、零代理，部署在 GitHub Pages。

**在线使用：[deepseekv5.github.io/chatjt](https://deepseekv5.github.io/chatjt)**

## 特点

- **ChatGPT 风格界面**：侧栏会话历史、居中消息流、胶囊输入框、模型切换菜单
- **免费模型直连**（已实测浏览器 CORS 放行，无需自建代理）：
  - **Pollinations**（GPT-6 Luna）— 免 Key，开箱即用
  - **OpenRouter `:free` 目录** — 即 Kilo 网关免费档的实际上游，填一个免费 Key 解锁全部免费模型
- **流式输出** + 自动接力：主源在产出内容前失败会自动切到备用源
- **Markdown 渲染**：标题 / 列表 / 表格 / 代码块（带复制按钮）/ 粗体 / 链接
- **数据只存本机**：会话与设置全部保存在浏览器 localStorage，不上传任何服务器

## 为什么不用 Kilo 网关直连

实测 `api.kilo.ai` 的响应不携带 `access-control-allow-origin` 头，浏览器
读不到跨域响应（客户端无解）；其免费模型（`openrouter/free`、各 `:free`）
本质是转发 OpenRouter，因此本站直连 OpenRouter 官方 API（CORS 全套放行）。
同理 OpenCode Zen 的 `/chat/completions` 预检返回 404，浏览器无法直连，
其对话能力需要服务端代理——本站定位纯静态，未接入。

## 本地运行

```bash
python3 -m http.server 8890
# 打开 http://127.0.0.1:8890
```

## 自定义 Key

点击左下角「设置」，粘贴 OpenRouter API Key（[免费获取](https://openrouter.ai/keys)）。
Key 仅存于本机浏览器 localStorage，不进仓库、不上传。
