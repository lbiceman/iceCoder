# npm CLI 安装包

| 文件 | 说明 |
|------|------|
| [ice-coder.tgz](./ice-coder.tgz) | `npm pack` 产物，固定文件名；需本机 Node.js 22+ |

在仓库根执行 `npm run release` 会生成 `ice-coder-<version>.tgz` 并复制到本目录。使用以下命令安装。

```bash
npm install -g ./ice-coder.tgz
iceCoder start
```
