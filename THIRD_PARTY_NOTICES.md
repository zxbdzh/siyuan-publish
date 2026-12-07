# Third-party notices

## Neo and Neo-Plus reading-style snapshot

`apps/server/assets/neo-brutalism/theme.css` is a modified, static reading-page snapshot derived from the Neo theme's `neo-palette-retroconsole` styles and the Neo-Plus plugin's color and texture definitions. `apps/server/assets/neo-brutalism/noise.png` is an unmodified texture extracted from Neo-Plus. These files are **not** licensed under this repository's root MIT License; they remain under GNU General Public License version 3 (GPL-3.0).

The snapshot was prepared on 2026-12-04 from upstream version 1.8.6. It retains only static styling needed for reading pages; editor menus and plugin JavaScript interactions are not included. The CSS is modified and dated by this notice. The PNG is copied unchanged. Both upstream repositories identify GPL-3.0 and provide byte-identical license texts.

- Neo 1.8.6: https://github.com/QYLexpired/Neo/tree/v1.8.6
- Neo-Plus 1.8.6: https://github.com/QYLexpired/Neo-Plus/tree/v1.8.6
- Neo license: https://github.com/QYLexpired/Neo/blob/v1.8.6/LICENSE
- Neo-Plus license: https://github.com/QYLexpired/Neo-Plus/blob/v1.8.6/LICENSE
- Neo-Plus source for the texture: https://github.com/QYLexpired/Neo-Plus/blob/v1.8.6/styles/texture/noise.scss
- Full GPL-3.0 text: [`apps/server/assets/neo-brutalism/COPYING`](./apps/server/assets/neo-brutalism/COPYING)
- Exact upstream commits, texture checksum and modification details: [`apps/server/assets/neo-brutalism/NOTICE.md`](./apps/server/assets/neo-brutalism/NOTICE.md)

Third-party dependencies retain their own licenses. This notice does not relicense them.

This exception also applies to these same files in the existing Git history and `v0.0.1` tag. The plugin installable package does not contain these server-side theme files.
