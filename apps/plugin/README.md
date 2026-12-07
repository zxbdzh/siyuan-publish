# SiYuan Publish

Publish a SiYuan document as a shareable web page, or publish a document tree to your personal blog. The plugin requires SiYuan 3.8.11 or later.

## Install

Build the plugin from source using the commands below, then copy the contents of `dist/` to `data/plugins/siyuan-publish/` in your workspace and enable the plugin in SiYuan. The build also creates `package.zip` with the same installable files.

## First use

1. Open the plugin from the top bar or the command panel. On mobile, run **Publish current document** from the command panel.
2. Enter and save the address of your publishing site.
3. Request a device code. Sign in to the site as its author and confirm the device on the verification page. Each SiYuan client needs its own authorization.
4. Open a document and choose **Publish current document**, then choose **Publish and create a link**. Copy the link when publishing finishes. Anyone with the link can read the document and its attached files.

Reopen the panel to check the previous publishing task after closing it or losing the connection. Each new share gets a separate link. Revoke a device from the site's device management page.

## Publish a blog

Right-click a notebook or document in the document tree and choose **Set as blog root**. Sign in to the site as its author and confirm the source on the page that opens.

- A notebook adds the notebook as a source. A document adds its containing subdirectory. The navigation label defaults to the notebook or document title and can be changed on the confirmation page.
- The menu is hidden when multiple items are selected. Duplicate sources are reported and can be renamed, reordered, or disabled on the site.
- Adding a source does not grant write access. The author must confirm access on the site.
- **Publish to blog (including subdocuments)** publishes the selected document tree. Documents marked as drafts are skipped.

The document-tree menu also lets you mark or unmark a document as a blog draft. A draft pauses publishing for its whole subtree.

## Build from source

From the repository root, run:

```bash
pnpm install
pnpm --filter @siyuan-publish/plugin typecheck
pnpm --filter @siyuan-publish/plugin test
pnpm --filter @siyuan-publish/plugin build
```

To build, install and enable the plugin for a local workspace in one step:

```bash
pnpm plugin:install -- --workspace "F:/SiYuan-note" --kernel http://127.0.0.1:64939 --site https://publish.example.com
```

The install script reads the API token from the workspace configuration, copies the build, and enables the plugin. SiYuan must trust third-party plugins. The site address is prefilled on first use; each device still needs to be authorized separately.

## License

SiYuan Publish plugin source and installable package are licensed under the MIT License; see the included `LICENSE` file. This applies to the plugin only, not to separate server assets. The server-side Neo / Neo-Plus style snapshot is licensed under GPL-3.0 and is not included in this plugin package.
