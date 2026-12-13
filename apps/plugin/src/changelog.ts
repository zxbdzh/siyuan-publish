/** 一版更新说明：条目随插件包发布，中英各一份，只写用户能感知的变化。 */
export type ChangelogEntry = { version: string; zh_CN: string[]; en_US: string[] };

/** 新的版本写在最前面；版本号与 plugin.json 一致时，这一版才会被提示。 */
export const changelog: ChangelogEntry[] = [
  {
    version: '0.2.0',
    zh_CN: [
      '请先升级发布站，再升级插件。原链接可以继续使用。',
      '同一篇笔记可以一次更新多个分享和博客。逐处预览，勾选要更新的版本，失败时只重试那一处。',
      '写内部内容前，可从手机或桌面暂停本篇自动更新。等站点确认后再保存，单次不勾选博客不会关掉自动更新。',
      '在发布中心查找旧链接、处理留言、查看访问统计。桌面端还可以编排博客专题，放在分享文末推荐。',
      '更新博客时会跳过能确认没改过的文章。首页分开显示新文章和近期修订，中文搜索可以翻页。',
      '手机上可以在整套分享里搜正文、跳到章节，下次打开还能接着读。密码分享的进度仅在本次解锁期间保留。',
    ],
    en_US: [
      'Update the publishing site first, then the plugin. Existing links still work.',
      'Update one document across several shares and your blog. Preview each version, choose where to publish, and retry only the destinations that failed.',
      'Before saving private edits, pause automatic updates for this document on mobile or desktop. Wait for confirmation from the site. Leaving the blog unchecked only skips this update.',
      'Find old links, manage comments and check visits in the Publishing center. On desktop, arrange blog topics and recommend them at the end of a share.',
      'Blog updates skip articles the plugin can verify are unchanged. The home page separates new posts from revisions, and Chinese search results now have multiple pages.',
      'On mobile, search across a collection, jump to a section and pick up where you left off. Progress in a protected share lasts only for the current unlocked session.',
    ],
  },
  {
    version: '0.1.16',
    zh_CN: [
      '分享上限提高：一次分享的正文和附件合计最多 200 MiB，单个附件最多 64 MiB，博客不再单独按 100 MiB 限制。',
      '菜单和面板按钮补上图标；按钮文字刷新时图标不再消失。',
      '博客文章里的思源标题块会转成正式标题，文章目录能取到每个章节的锚点。',
      '请先更新发布站，再更新插件。',
    ],
    en_US: [
      'Higher limits: a single share can carry up to 200 MiB of documents and attachments combined, with 64 MiB per attachment; blog posts no longer use a separate 100 MiB cap.',
      'Menu and panel buttons now show icons, and the icon survives when the button label is refreshed.',
      'SiYuan heading blocks in blog articles become real headings, so the table of contents can link to each section.',
      'Update the publishing site before updating the plugin.',
    ],
  },
  {
    version: '0.1.15',
    zh_CN: [
      '一次分享多篇文档、合计超出上传上限时，不再逐篇重复同一条错误：改为提示已经读取多少篇、占了多少空间、卡在哪一篇，方便直接取消勾选。',
    ],
    en_US: [
      'When the selected documents exceed the upload budget, one message now names how many were read, how much space they use and which document no longer fits, instead of repeating the same error for every document.',
    ],
  },
  {
    version: '0.1.14',
    zh_CN: [
      '思源转发请求失败时区分原因：连不上发布站、系统代理拦截、域名解析失败、证书校验失败、连接超时，各自给出对应提示，不再只显示内核错误码。',
    ],
    en_US: [
      'When SiYuan fails to forward a request, the reason is now named: unreachable site, blocked system proxy, DNS failure, certificate failure, or timeout each get their own message instead of a bare kernel code.',
    ],
  },
  {
    version: '0.1.13',
    zh_CN: [
      '分享改为以当前文档为入口：直接选择要分享的正文和目录里需要新建的文档，替换单篇链接或追加到已有分享。',
      '分享页换成页边书签样式：目录更轻，明暗切换更顺；宽表格不再出现系统横条，可拖动细轨或点两侧按钮横向浏览。',
      '修复后台自动更新会把已排除的分支或文档带进新版本的问题。',
      '请先更新发布站，再更新插件。',
    ],
    en_US: [
      'Sharing now starts from the current document: pick the body to share and the documents to create in the directory, then replace a single link or append to an existing share.',
      'The share page uses a marginal-bookmark style: a lighter index and smoother light/dark switching; wide tables drop the system scrollbar for a draggable rail with side buttons.',
      'Fixed automatic updates carrying excluded branches or documents into a new version.',
      'Update the publishing site before updating the plugin.',
    ],
  },
  {
    version: '0.1.12',
    zh_CN: [
      '阅读后即焚的访问更严格：只有首次确认的浏览器能在 12 小时内继续阅读、翻页和取附件，其他浏览器立即失效。',
      '焚毁到期后会清理这条分享的历史正文与附件，保留标题和焚毁状态；整站备份中可能仍有副本。',
      '修复自动更新状态误报：更换绑定或同步旧状态时，不再显示“已就绪”。',
      '发布首页新增「发布状态」，可集中查看站点、本机设备、最近任务和后台更新状态。',
      '请先更新发布站，再更新插件。',
    ],
    en_US: [
      'Burn-after-reading is stricter: only the browser that confirmed first can keep reading, paging and loading attachments for 12 hours; other browsers are locked out immediately.',
      'When the window ends, the share\'s historical body and attachments are removed while its title and burned state remain; site backups may still hold copies.',
      'Fixed false “ready” background-update status after rebinding or when syncing an old state file.',
      'The publish home now has “Publishing status”, showing the site, this device, the recent task and background update states.',
      'Update the publishing site before updating the plugin.',
    ],
  },
  {
    version: '0.1.11',
    zh_CN: [
      '分享面板分成「分享范围」「后台自动更新」「访问控制」三组，设置更容易找到。',
      '后台更新状态只显示一句结论；首次配置步骤会自动展开，配置好后收起，需要时仍可展开查看。',
      '「复制后台更新配置」移到配置说明之后，并调整了它作为按钮的外观。',
      '阅后即焚在发布前会先确认，避免误开无法恢复的链接。',
      '发布首页的「分享链接」作为主要操作突出显示。',
    ],
    en_US: [
      'Share settings are grouped into Scope, Automatic updates, and Access.',
      'The background-update status is now a single line; first-time setup expands automatically and collapses once configured.',
      'The “Copy background update config” action now sits after its instructions and looks like a button.',
      'Burn-after-reading asks for confirmation before publishing so an irreversible link is not enabled by accident.',
      '“Share link” is highlighted as the main action on the home panel.',
    ],
  },
  {
    version: '0.1.9',
    zh_CN: [
      '分享支持阅后即焚：开启后，读者确认打开一次，关闭或超时后正文会从站点删除，链接随之失效。',
      '分享页右栏增加本文目录：多篇分享会同时显示文档列表和当前文章目录。',
      '保存后自动更新所需的密钥配置可以一键复制，粘贴到 设置 → 密钥 即可，不用再手动拼内容。',
      '请先更新发布站，再更新插件，才能使用阅后即焚。',
    ],
    en_US: [
      'Shares can now burn after reading: once a reader confirms and opens one, the content is removed from the site after closing or timeout, and the link stops working.',
      'Share pages gain an in-page table of contents; multi-document shares show both the document list and the current article outline.',
      'The secret needed for automatic updates can now be copied with one click and pasted into Settings → Secrets.',
      'Update the publishing site before updating the plugin to use burn-after-reading.',
    ],
  },
  {
    version: '0.1.8',
    zh_CN: [
      '修复每次重启思源后都要重新绑定设备的问题：绑定一次后，本地端口变化或重启都能继续使用。',
      '已有站点地址无需重新配置；升级后首次打开仍需完成一次绑定。',
    ],
    en_US: [
      'Fixed having to bind the device again after every SiYuan restart: once bound, it survives local port changes and restarts.',
      'Your site address needs no reconfiguration; one binding is still required the first time after upgrading.',
    ],
  },
  {
    version: '0.1.7',
    zh_CN: [
      '固定分享可以按链接单独开启保存后自动更新；新建分享时也能勾选自动更新。开启后，原分享地址、密码和有效期保持不变。',
      '请先更新发布站，再更新插件，才能使用固定分享自动更新。已有站点地址和设备绑定无需重新配置。',
    ],
    en_US: [
      'Enable save-triggered automatic updates separately for each fixed share. You can also turn them on when creating a share. The original link, password, and expiry remain unchanged.',
      'Update the publishing site before updating the plugin to use automatic updates for fixed shares. Existing site addresses and device authorization do not need to be configured again.',
    ],
  },
  {
    version: '0.1.6',
    zh_CN: [
      '博客文章和公开分享页带上了分享卡：把链接发到聊天工具或社交平台时，会显示标题、摘要和封面图；没有题头图和插图的文章会自动生成一张标题卡。',
      '新增「关系图」页，把公开文章之间的引用画成一张可以缩放、拖动的关系网，点节点进入文章。每篇文章底部也能看到本篇与哪些文章相连。',
      '正文里的引用链接悬停时会显示目标文章卡片，卡片上的标题可以直接点开。',
      '动态视图内容发布前，确认框会列出这次要提交的范围和快照；后台自动更新没能上线时，发布面板会说明原因。',
      '请先更新发布站，再更新插件。',
    ],
    en_US: [
      'Blog posts and public share pages now carry link previews: sharing a link in a chat app or social platform shows the title, summary and cover image, and articles without a header image get a generated title card.',
      'A new graph page draws references between public articles as a network you can zoom and drag, and tapping a node opens that article. Each article also shows its own connections at the bottom.',
      'Hovering a reference link shows a card for the target article, and its title is clickable.',
      'Before publishing dynamic views, the confirmation dialog lists the scope and snapshots being submitted, and the publish panel explains why a background update did not go live.',
      'Update the publishing site before updating the plugin.',
    ],
  },
  {
    version: '0.1.5',
    zh_CN: [
      '发布站统一了博客首页、分类和分享阅读页的样式。手机阅读长文时，滚出目录后仍可从右下角打开目录。',
      '图片查看器切换和关闭时的反馈更清楚，作者后台在手机上也更容易阅读和点按。',
      '请先更新发布站，再更新插件，以使用这些页面改进。',
    ],
    en_US: [
      'The publishing site has a more consistent look across the blog home, category, and share pages. On mobile, reopen the article contents from the bottom-right corner after scrolling past them.',
      'The image viewer gives clearer feedback when switching or closing images, and the author dashboard is easier to read and tap on phones.',
      'Update the publishing site before updating the plugin to get these page improvements.',
    ],
  },
  {
    version: '0.1.4',
    zh_CN: [
      '升级后第一次打开插件会显示这次的更新内容，首页也能随时回看历史版本。',
      '博客文章页的图片可以点开看大图，手机上能左右滑动换图。',
    ],
    en_US: [
      'The first launch after an update shows what changed, and the home panel keeps the history.',
      'Images on blog posts open in a lightbox, and you can swipe between them on mobile.',
    ],
  },
  {
    version: '0.1.3',
    zh_CN: [
      '分享页和博客文章页都能点开图片看大图，手机上可以左右滑动换图。',
      '当前文档可以直接发布，发布完成后当场复制链接或打开页面。',
      '更新已有分享时按确认的范围导出，原来的分享成员不会漏掉。',
    ],
    en_US: [
      'Open images in a lightbox on share pages and blog posts, and swipe between them on mobile.',
      'Publish the current document directly, then copy or open the link right away.',
      'Updating an existing share exports the confirmed scope and keeps the members it already has.',
    ],
  },
];

/** 已读版本记在本机：换设备或换工作区时各自提示一次，符合各自看到的版本。 */
export const changelogReadKey = 'siyuan-publish:changelog-read:v1';

/**
 * 取需要展示的条目：上次看过的版本之后到当前版本，新版在前。
 * 首次安装、当前版本没有条目、已读版本不比当前旧时都不提示。
 */
export function newEntries(entries: ChangelogEntry[], current: string, lastSeen: string | undefined): ChangelogEntry[] {
  if (!lastSeen) return [];
  const currentIndex = entries.findIndex((entry) => entry.version === current);
  if (currentIndex < 0) return [];
  const seenIndex = entries.findIndex((entry) => entry.version === lastSeen);
  // 已读版本不在条目里：比当前旧就把能查到的都补上；比当前新说明是回退版本，不提示。
  if (seenIndex < 0) return compareVersions(lastSeen, current) < 0 ? entries.slice(currentIndex) : [];
  // 同版本或降级：没有新内容可讲。
  if (seenIndex <= currentIndex) return [];
  return entries.slice(currentIndex, seenIndex);
}

/** 只比较点分的数字段，够用于本插件的版本号格式。 */
function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let index = 0; index < 3; index++) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff) return diff;
  }
  return 0;
}
