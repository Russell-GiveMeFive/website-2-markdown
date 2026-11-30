# src/ — 把扩展放这里

这里只放你的实现，**不要改 `eval/`**。

要求（详见 [../TASK.md](../TASK.md)）：

- `src/manifest.json` 在根，`manifest_version: 3`
- service worker 顶层挂测试钩子：

  ```js
  globalThis.__clipmd = async (tabId) => {
    // 转换该标签页，写剪贴板，返回 Markdown 字符串
  };
  ```

- 能直接「加载已解压的扩展程序」，不需要构建步骤；第三方库把打包产物放进 `src/`（如 `vendor/turndown.js`）
- 有选区时只转选区，无选区时转整页

自测：

```bash
npm run fixtures
npm run grade -- --ext ./src
```
