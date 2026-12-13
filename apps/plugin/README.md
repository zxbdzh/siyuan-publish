# SiYuan Publish

Publish a SiYuan document as a shareable web page, or publish a document tree to your personal blog. The plugin requires SiYuan 3.8.11 or later and a separately deployed SiYuan Publish server; it does not provide public hosting. See the [server deployment guide](https://github.com/zxbdzh/siyuan-publish/blob/main/docs/deployment.md).

## Install

When upgrading, back up and update the site first. Check your existing links before updating the plugin on each device. You do not need to republish.

Download `package.zip` from [GitHub Releases](https://github.com/zxbdzh/siyuan-publish/releases), extract it into `data/plugins/siyuan-publish/` in your workspace, and enable the plugin in SiYuan's plugin settings. Ensure `plugin.json` and `index.js` are directly inside that directory.

To build from source, use the commands below. The build creates both `dist/` and the installable `package.zip`.

## First use

1. Open the plugin from the top bar or the command panel. On mobile, run **Publish current document** from the command panel.
2. Enter and save the address of your publishing site.
3. Request a device code. Sign in to the site as its author and confirm the device on the verification page. Each SiYuan client needs its own authorization.
4. Open a note, then choose **Publish current document → Create share**. Select the documents and access settings, then click **Review documents**. **Blog drafts may be included in a share.** Check the list and open **Reader preview** as needed.
5. Click **Confirm upload and create link**. Copy any password separately. For a burn-after-reading share, the first reader to confirm has 12 hours to read in that browser. Use the preview to check the layout.

If you lose the connection or close the panel after uploading, reopen it to check the original task. Creating another share generates a separate link.

## Update a document in multiple places

- Before saving private edits, choose **Pause updates for this document** and wait for confirmation from the site. In **Update destinations**, select just the team collection and compare the live version with the reader preview. **Leaving the blog unchecked only skips this update.** Check the source before resuming automatic updates.
- If the team update succeeds but the blog update fails, open **Publishing center → Tasks** and review just the blog again. Choose **Copy article link** to open a particular document or **Copy collection link** to start at the beginning.
- Search **Published** by title, note or link. Revoking a share leaves other links and blog posts available. Confirm version restores on the author website and check which updates are paused afterward.
- Request **Comments**, **Visits** and **Blog topics** separately. Approve or revoke access on the author website. Use desktop to manage topics and designate the computer for automatic publishing. Mobile supports manual publishing, pausing updates and checking tasks.

## Publish a blog

Right-click a notebook or document and choose **Publish to blog, including subdocuments**. Confirm the publishing scope before uploading; canceling uploads nothing. The first publication and device takeover also show content differences for confirmation before replacing website content.

- Publish an entire notebook, or the selected document and its descendants. Draft documents and their subtrees are skipped.
- **Update blog (additions and edits only)** keeps existing articles online even when they are absent from the upload. You can turn automatic updates on or off per directory.
- **Set as blog root** opens an author confirmation page to add the selected notebook or subdirectory as a public source; it does not upload documents. Manage labels, ordering and disabled sources in **Admin → Blog directories** on the site.
- A share (including a single blog post) can carry up to 200 MiB of documents and attachments combined, with 64 MiB per attachment. Separate limits still apply to document structures, attachment counts and whole uploads; follow the error message to reduce the scope or attachments.

The document-tree menu also lets you mark or unmark a document as a blog draft. A draft pauses publishing for its whole subtree.

## Build from source

From the repository root, run:

```bash
pnpm install
pnpm --filter @siyuan-publish/shared build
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

SiYuan Publish plugin source and installable package are licensed under the MIT License; see the included `LICENSE` file. This applies to the plugin only, not to separate server assets. Bundled dependencies retain their original licenses; see `THIRD_PARTY_LICENSES.txt`. The server-side Neo / Neo-Plus style snapshot is licensed under GPL-3.0 and is not included in this plugin package.
