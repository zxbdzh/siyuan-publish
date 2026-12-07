# Neo / Neo-Plus 阅读样式快照

本目录的 `theme.css` 与 `noise.png` 按 GNU General Public License version 3（GPL-3.0）分发，不受仓库根目录的 MIT 许可证覆盖。上游作者保留相应权利；GPL 全文见同目录 `COPYING`。本快照不提供担保，具体条款见 `COPYING` 第 15、16 节。

## 来源

- Neo 主题 v1.8.6，提交 `b2fa0388342a7cb05e0da14e603c8365a951feda`：https://github.com/QYLexpired/Neo/tree/v1.8.6
- Neo-Plus 插件 v1.8.6，提交 `c80e6264c8f755140247fab678063c6952ceb30a`：https://github.com/QYLexpired/Neo-Plus/tree/v1.8.6
- Neo 许可：https://github.com/QYLexpired/Neo/blob/v1.8.6/LICENSE
- Neo-Plus 许可：https://github.com/QYLexpired/Neo-Plus/blob/v1.8.6/LICENSE
- 纹理源文件：https://github.com/QYLexpired/Neo-Plus/blob/v1.8.6/styles/texture/noise.scss

## 修改说明

2026-12-04，本项目从 Neo 的 `neo-palette-retroconsole` 派生规则与 Neo-Plus 的配色、纹理定义提取静态阅读样式，并修改为站点控件映射；只保留阅读页配色、硬阴影、标题序号和纹理，不包含编辑器菜单与插件 JavaScript 交互。标题序号使用可直接读取的空格与字符。`noise.png` 从上述纹理源文件的 Base64 数据原样提取，未修改图像，SHA-256 为 `f8d09a408c0515c9b2551e3a0b0060ee11f6055e73de4b5f1ddfb38b1961f258`。

2026-12-07，补充许可与来源说明，并使静态资源导入保留这些声明；没有改变样式规则和纹理。

`theme.css` 是此快照的可编辑 CSS 源码，`noise.png` 是上游原始 PNG；无需构建即可使用。上述上游链接提供完整版本源码。重新分发本快照时，应保留本说明及 `COPYING`。
