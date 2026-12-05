# Pages

一个运行在浏览器中的、开放的、轻量级小程序运行时。

应用是一份 `.page` 文件。正式标准是 [Page 0.1](PAGE_FORMAT.md)：包格式、隔离、`page` API、权限和进程生命周期。本仓库是该标准的参考实现。

## 运行模型

宿主是静态页面。System Worker 管进程表、存储、网络和总线。每个应用的脚本跑在自己的沙箱里。

1. 窗口正文是不透明 iframe，只给 `sandbox="allow-scripts"`。文档 CSP 为 `default-src 'none'`，样式只许内联。页面脚本不在这份文档里执行。
2. iframe 用 blob URL 启动 classic worker。脚本执行前，worker 删掉全局对象上可配置的网页 API，再放回 `console` 和计时器。用 `Function` 构造出来的代码同样看不见这些 API，也看不见通向宿主的通道。
3. 应用通过参数 `page` 访问 DOM、存储、网络、总线和进程。DOM 桥在不透明文档里。其余调用进入 System Worker，按清单逐次检查。未声明的能力默认拒绝。

不透明源把漏删的网页 API 挡在宿主存储和宿主 DOM 之外。CSP 挡住沙箱内的网络，包括 `import()`、`importScripts`，以及 HTML / CSS 的外部资源。

HTML 和 CSS 只挂在这份不透明文档自己的 shadow root 里，不进宿主页面。动态 HTML 走同一条插入路径。脚本是异步函数体，可以使用顶层 `await`。

## 壳

主屏图标启动 `public/pages/` 里的示例。再次点同一个名字，会把已经在跑的进程调到前台并恢复它。Install 把本地 `.page` 记进 OPFS（`system/apps/`）再启动；同名安装会换掉包并停掉正在跑的同名进程，`page.store` 还在。Files 里可以卸载，卸载会停进程、删安装包和那份存储。窗口收起后进程还在，计时器暂停，总线和 DOM 事件先排队。界面一次只显示一个前台窗口。关闭结束进程，安装还在。

存储在 Origin Private File System，按应用名分成 `pages/<name>/<key>.json`。

| 示例       | 内容                                       |
| ---------- | ------------------------------------------ |
| `hello`    | 计数、存储、总线、同源请求                 |
| `clock`    | 每秒广播一次时间                           |
| `settings` | 主题，写入存储并在 `settings` 主题上广播   |
| `files`    | 启动应用、进程列表、键值文件               |
| `denied`   | 只声明 `dom`，用来看未授权调用被拒绝       |

## 开发

```bash
npm install
npm run dev
```

| 命令                | 作用                                      |
| ------------------- | ----------------------------------------- |
| `npm run build`     | 类型检查并构建到 `dist/`                  |
| `npm run preview`   | 预览构建结果                              |
| `npm run typecheck` | `tsc --noEmit`                            |
| `npm run lint`      | ESLint                                    |
| `npm run deploy`    | 构建后用 Wrangler 部署                    |

部署目标是 `pages.openhub.today`，见 `wrangler.jsonc`。

## 源码

| 路径                     | 内容                         |
| ------------------------ | ---------------------------- |
| `src/main.ts`            | 壳、窗口、沙箱启动           |
| `src/system.worker.ts`   | 调度与内核                   |
| `src/sandbox.ts`         | 不透明 iframe 与内核转发     |
| `src/frame.js`           | 应用文档、DOM 桥             |
| `src/sandbox.worker.js`  | 页面脚本所在的 realm         |
| `src/page.ts`            | `.page` 解析                 |
| `src/api.ts`             | 宿主与内核的类型             |
| `public/pages/`          | 示例包                       |
