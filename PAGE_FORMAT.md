# Page 0.1

状态：正式标准。日期：2026-12-05。

本文件是规范。「必须」「不得」「可以」只表示规范性要求。本仓库是参考实现，版本 `0.1.0`。宿主的主屏、窗口装饰和安装按钮不是本标准的一部分，只要满足第 8 节。

Page 是一个运行在浏览器中的、开放的、轻量级小程序运行时。一个应用是一份 `.page` 包。

## 1. 版本

包内 `$page` 必须是字符串 `"0.1"`。其他值（包括起草期间用过的 `"1.0"`）必须拒绝，错误为 `unsupported page format version: …`。

本标准已规定的行为要改，必须更换 `$page`。只追加可选字段或新的权限字符串，可以留在 `0.1`。实现遇到不认识的字段必须忽略，不得因此拒绝整份包。不认识的权限字符串不得授予任何能力。

## 2. 包

包是一个 JSON 对象。媒体上就是一份 UTF-8 文本，扩展名 `.page`。

| 字段          | 类型     | 必须 | 规则                                                                 |
| ------------- | -------- | ---- | -------------------------------------------------------------------- |
| `$page`       | string   | 是   | 只能是 `"0.1"`                                                       |
| `name`        | string   | 是   | 应用名。不得是 `""`、`"."`、`".."`                                   |
| `html`        | string   | 是   | 去掉两端空白后不得为空                                               |
| `css`         | string   | 是   | 可以是 `""`                                                          |
| `js`          | string   | 是   | 可以是 `""`。见第 4 节                                               |
| `permissions` | string[] | 否   | 缺省 `[]`，即拒绝全部内核能力。每一项必须是字符串。重复项没有额外含义 |

`name`、`html`、`css`、`js` 缺席或不是字符串，必须拒绝。`permissions` 存在但不是字符串数组，必须拒绝。上述结构错误的消息以 `invalid .page file:` 开头。

```json
{
  "$page": "0.1",
  "name": "hello",
  "permissions": ["dom"],
  "html": "<h2>Hello</h2>",
  "css": "h2 { margin: 0 }",
  "js": "const h = await page.$('h2')\nawait h.text('Hello')"
}
```

`html` 与 `css` 必须挂进该应用不透明文档里的 shadow root，不得解析进宿主文档。样式不得漏出这份不透明文档。初始 `html`、`css`，以及第 5.1 节的动态 HTML 和行内样式，其中的外部资源（包括 `@import`、`url()`，以及会加载或导航的元素和属性）不得发出请求，也不得把这份不透明文档导航走。这些资源不是 `net` 权限，不得走宿主网络。

## 3. 隔离

页面脚本不得跑在宿主源上，也不得直接拿到网页平台。符合标准的实现必须同时满足下面三层。

**不透明文档。** 应用内容在 iframe 里。只许 `sandbox="allow-scripts"`，不得给 `allow-same-origin`、`allow-top-navigation`、`allow-popups`、`allow-forms`。文档 CSP 必须是 `default-src 'none'; base-uri 'none'; form-action 'none'; navigate-to 'none'; style-src 'unsafe-inline'; script-src 'nonce-<随机>' 'unsafe-eval'; script-src-attr 'none'; worker-src blob:`。`nonce` 只发给中继脚本。页面脚本不得在这份文档里执行。中继脚本挂载 `html` / `css`、实现 DOM 桥，并把内核调用转给宿主。

**删掉网页 API 的 classic worker。** iframe 用 blob URL 启动 worker。脚本运行前，必须删除全局对象原型链上、直到且不含 `Object.prototype` 的每一个可配置属性，但保留下表。然后再放回 `console` 和计时器。

必须保留的语言内建：`Object`、`Function`、`Array`、`Number`、`String`、`Boolean`、`Symbol`、`BigInt`、`Math`、`JSON`、`Date`、`Promise`、`Map`、`Set`、`WeakMap`、`WeakSet`、`WeakRef`、`FinalizationRegistry`、`RegExp`、`Error`、`EvalError`、`RangeError`、`ReferenceError`、`SyntaxError`、`TypeError`、`URIError`、`AggregateError`、`ArrayBuffer`、`DataView`、`Proxy`、`Reflect`、`Intl`、`parseInt`、`parseFloat`、`isNaN`、`isFinite`、`decodeURI`、`decodeURIComponent`、`encodeURI`、`encodeURIComponent`、`NaN`、`Infinity`、`undefined`、`globalThis`、`self`、八种 TypedArray、`BigInt64Array`、`BigUint64Array`、`Atomics`。

放回的 `console` 必须冻结，且只含 `log`、`info`、`warn`、`error`、`debug`。放回的计时器是 `setTimeout`、`clearTimeout`、`setInterval`、`clearInterval`、`queueMicrotask`。

`fetch`、存储、`Worker`、`postMessage`、`location`、`document` 以及其他网页 API 不得出现。用 `Function` 构造出来的代码在同一个 realm 里，同样看不见它们，也看不见通向宿主的通道。那条通道必须是词法绑定，不得挂到全局对象上。

**内核逐次检查。** DOM、存储、网络、总线、进程控制只能通过参数 `page`。不透明文档放行的 DOM 方法只有查询、改写、监听和取消监听。其余调用进入系统内核，按 `permissions` 逐次检查。

不透明源必须把没删掉的网页 API 挡在宿主存储和宿主 DOM 之外。文档 CSP 必须挡住沙箱内的网络，包括 `import()`、`importScripts`，以及 `html` / `css` 里的外部资源。

## 4. 脚本

`js` 是一段严格模式的异步函数体，唯一参数名是 `page`。顶层 `await` 必须可用。实现必须把脚本包进严格模式，而不是依赖脚本自己写 `'use strict'`。

顶层函数体抛出的异常，以及它返回的被拒绝的 promise，必须报告给宿主。计时器回调里的异常不要求送达宿主。

`page.id` 是本次运行期内不回收的非负整数。`page.name` 是包里的 `name`。二者都是同步值，不是 promise。跨线程的方法返回 promise，调用方必须 `await`。`page.on`、`page.off`、`page.onPause`、`page.onResume` 以及元素上的 `on` / `off` 是同步的，不返回 promise。

## 5. `page` 对象

### 5.1 DOM

没有 `dom` 时不得挂上 DOM 桥。静态 `html` / `css` 仍然挂载。此时任何 DOM 调用必须拒绝，消息为 `permission denied: dom (page "<name>")`。

`page.root` 是不透明文档里 shadow root 的句柄。`page.$(sel)` 返回第一个匹配句柄或 `null`。`page.$$(sel)` 返回句柄数组，可以是空数组。选择器非法时必须拒绝。

| 成员                           | 行为                                                                 |
| ------------------------------ | -------------------------------------------------------------------- |
| `el.text()` / `el.text(v)`     | 读或写 `textContent`。读的结果可以是 `null`                          |
| `el.html(v)`                   | 与初始 `html` 同一条插入路径，替换该元素的子节点                     |
| `el.attr(n)` / `el.attr(n, v)` | 读或写属性。读不到时为 `null`                                        |
| `el.css(prop, v)`              | 写一条行内样式                                                       |
| `el.$(sel)` / `el.$$(sel)`     | 在该元素内查询                                                       |
| `el.on(type, cb)`              | 订阅 DOM 事件                                                        |
| `el.off(type, cb)`             | 取消其中一个回调                                                     |
| `el.release()`                 | 丢掉该元素在不透明文档里的句柄。对 `page.root` 调用没有效果          |

写操作（`text` / `html` / `attr` / `css` / `release`）必须在同一个微任务里合成一批，再交给不透明文档。读操作（`$`、`$$`、`text()`、`attr()`）必须先把待写的批刷出去，保证先后顺序。`el.html()` 不得执行脚本，不得创建嵌套浏览上下文，不得因此触达宿主文档。

同一个元素、同一种事件，不透明文档里只能有一个监听。多个 `on` 回调在沙箱内分发。最后一个 `off` 必须移除那个监听。

事件回调拿到的是纯对象快照，只许包含当时确实是字符串、数字或布尔的这些字段：`value`、`checked`、`key`、`code`、`button`、`detail`。没有的字段不得出现。不得把 `Event` 对象本身交进沙箱。

### 5.2 `page.store`

持久键值，背后是运行时源的 OPFS。路径必须是：

`pages/<encodeURIComponent(name)>/<encodeURIComponent(key)>.json`

应用只能看见自己的 `name` 下面的键。值用 `JSON.stringify` 写入、`JSON.parse` 读出。因此：

- 缺键、读不出文件，都必须得到 `null`，不得得到 `undefined`
- `JSON.stringify` 结果不是字符串时（`undefined`、函数、symbol）必须拒绝，消息为 `store value must be JSON`
- `NaN` 和 `Infinity` 写成 `null`，对象里值为 `undefined` 的字段会被丢掉。这是 JSON 的规则
- `keys()` 的顺序没有意义

需要权限 `storage`。

### 5.3 `page.fetch`

沙箱里没有 `fetch`。请求在系统内核里发出。相对 URL 先按运行时源解析，再做权限判断，再发请求。遵守该源的 CORS。

成功时得到 `{ status, statusText, headers, body }`。`headers` 是普通对象，`body` 永远是文本。网络失败时拒绝的是该次请求的错误，不是权限错误。

`opts` 可以带 `method`、`headers`、`body`。需要 `net`、`net:same-origin` 或匹配的 `net:<前缀>`。

### 5.4 总线

`page.emit(topic, data)`、`page.on(topic, cb)`、`page.off(topic, cb)` 是进程之间的发布订阅。`emit` 不得投递给发出者自己。数据按结构化克隆传递。不保证送达，也不重放。

`on` / `off` 是同步的。同一主题的多个回调在本地分发，内核侧只保留一条订阅；最后一个 `off` 必须取消它。内核拒绝订阅时，必须丢掉该主题已登记的本地回调，并把拒绝报告给宿主，不得让 `on` 自己变成被拒绝的 promise。

需要 `bus` 或精确的 `bus:<topic>`。`bus:settings` 不包含 `bus:settings/extra`。

### 5.5 进程

| 成员                   | 行为                                                         | 权限            |
| ---------------------- | ------------------------------------------------------------ | --------------- |
| `page.list()`          | `{id, name, permissions, state}[]`。`state` 是 `running` 或 `paused` | `sys:list`      |
| `page.launch(url)`     | 从 URL 再解析一份包并新建进程。同名也新建                   | `sys:launch`    |
| `page.open(name)`      | 已有同名进程则把最早的那个调到前台，否则启动已安装的包       | `sys:launch`    |
| `page.apps()`          | 已安装包的 `{name, permissions}[]`，按 `name` 排序           | `sys:apps`      |
| `page.uninstall(name)` | 停掉该名字的全部进程，删除安装包和该名字的 store            | `sys:uninstall` |
| `page.close(id)`       | 结束另一个进程                                               | `sys:close`     |
| `page.exit()`          | 结束自己。不需要权限                                         | 无              |

`page.onPause(cb)` 与 `page.onResume(cb)` 登记同步回调，不需要权限。同一个函数重复登记只算一次。

## 6. 权限

默认拒绝。一次调用只看这一次。清单里的 `*` 授予全部能力，包括本标准以后追加的权限。

| 权限              | 授予                                                                                          |
| ----------------- | --------------------------------------------------------------------------------------------- |
| `*`               | 全部                                                                                          |
| `dom`             | 第 5.1 节的 DOM 桥                                                                            |
| `storage`         | `page.store`                                                                                  |
| `net`             | `page.fetch` 任意 URL                                                                         |
| `net:same-origin` | 解析后的 URL 与运行时源同源                                                                   |
| `net:<前缀>`      | 解析后的绝对 URL（`href`）以 `<前缀>` 开头。`net:same-origin` 不是前缀                       |
| `bus`             | 全部主题                                                                                      |
| `bus:<topic>`     | 这一个主题，全字匹配                                                                          |
| `sys`             | `list`、`launch`、`open`、`apps`、`uninstall`、`close`。不含 `exit`，因为 `exit` 本来就总是允许 |
| `sys:list`        | `page.list`                                                                                   |
| `sys:launch`      | `page.launch` 与 `page.open`                                                                  |
| `sys:apps`        | `page.apps`                                                                                   |
| `sys:uninstall`   | `page.uninstall`                                                                              |
| `sys:close`       | `page.close`                                                                                  |

内核拒绝时，promise 的拒绝值是 `Error`。消息必须是：

`permission denied: <权限> (page "<name>")`

页面看得见的是这句消息，看不见内核内部的错误类名。`<权限>` 对存储、DOM 和 `sys:*` 就是上表里的那一项；对网络是 `net:` 加上解析后的绝对 URL；对总线是 `bus:` 加上主题。

检查必须发生在内核或宿主，不得交给沙箱自己判断。

## 7. 生命周期

进程有两种状态：`running`、`paused`。宿主决定何时切换。状态记成 `paused` 时，必须同时做到：

- `setTimeout`、`setInterval`、`queueMicrotask` 不得触发。`setTimeout` 恢复后按剩余时间继续，`setInterval` 恢复后重新按原间隔计时
- 总线事件和 DOM 事件必须排队，恢复时先于 `onResume` flush
- 先调用 `onPause`，再冻结。恢复并 flush 队列之后调用 `onResume`
- 已经开始的 `await` 仍会结束。本标准不要求把微任务队列冻住

结束进程（`close`、`exit`、宿主卸载）必须丢掉进程记录、总线订阅和沙箱。安装包是否保留，见下一节。

安装包存在运行时 OPFS 的 `system/apps/<encodeURIComponent(name)>.json`，内容是包原文。安装必须先解析。同名安装替换原文，并停掉这个名字正在跑的进程，使下次打开跑新源。`page.store` 在安装时保留，在卸载时删除。

`open` 只复用同名进程里最早创建的一个。`launch` 永远新建，所以同一个 `name` 可以同时有多个进程。

内置示例可以不进安装表，由宿主用 URL 打开。这不改变上面的进程规则。

## 8. 一致性

称符合 Page 0.1，必须全部做到：

1. 按第 2 节解析，拒绝草案标记 `"1.0"`
2. 按第 3、4 节隔离并执行脚本
3. 按第 5、6 节提供 `page`，并在内核侧拒绝未授权调用
4. `page.store` 的路径、JSON 规则和缺键 `null` 与第 5.2 节一致
5. 把进程标成 `paused` 时遵守第 7 节

参考实现另外只保留一个 `running` 进程，其余在离开前台时标成 `paused`。别的宿主可以同时跑多个 `running` 进程。它一旦标成 `paused`，仍然必须冻结。

## 9. 不保证

- 删不掉的全局属性一定不存在。它们不得因此碰到宿主源的存储、DOM 或网络
- 暂停期间已经在飞的 `await` 会停住
- 总线一定送达、按序、只到一次
- `launch` 会合并同名进程
- 计时器的精度
