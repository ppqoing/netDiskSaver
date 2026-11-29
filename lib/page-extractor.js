// 单页和批量共用的只读正文提取器，不点击页面或提交购买。
(function (global) {
  'use strict';
  // 排除页面公共区域和评论；.otherfloor 是论坛回复楼层，.jammer 是反复制噪声。
  const IGNORED_TEXT_SELECTOR =
    'script, style, noscript, template, [hidden], [aria-hidden="true"], .jammer, #netdisk-saver-host, ' +
    'aside, nav, header, footer, [role="navigation"], [role="complementary"], ' +
    '#comments, .comments, .comment-list, .comment, .replies, .reply, .otherfloor';
  // 块级标签用于把递归读取的文字恢复成稳定行边界，便于邻近提取码匹配。
  const TEXT_BLOCK_TAGS = new Set([
    'ADDRESS',
    'ARTICLE',
    'BLOCKQUOTE',
    'DIV',
    'DL',
    'FIGCAPTION',
    'FIGURE',
    'FOOTER',
    'H1',
    'H2',
    'H3',
    'H4',
    'H5',
    'H6',
    'HEADER',
    'LI',
    'MAIN',
    'P',
    'SECTION',
    'TD',
    'TR',
  ]);

  // 判断节点是否应从页面文字中排除：除显式隐藏元素外，也过滤零透明度和零字号内容。
  function isIgnoredTextElement(element) {
    if (element.matches(IGNORED_TEXT_SELECTOR)) return true;
    const style = getComputedStyle(element);
    return (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.visibility === 'collapse' ||
      style.opacity === '0' ||
      style.fontSize === '0px'
    );
  }

  // 正文或锚点的祖先隐藏/属于评论时，也不能绕过排除规则读取其内容。
  function isReadableElement(element) {
    for (let current = element; current; current = current.parentElement) {
      if (isIgnoredTextElement(current)) return false;
    }
    return true;
  }

  // 论坛只选择首帖，保留与正文同属 .pcb 的下载框，不扫描后续回复楼层。
  // 普通文章优先 article/main；无法确定正文时返回空，不退回整页扫描。
  function contentRoot() {
    const post = document.querySelector('[id^="post_"] .pcb, [id^="postmessage_"], .t_f'); // 首帖正文及配套下载框。
    if (post) return post.closest('.pcb') || post;
    return [...document.querySelectorAll('article')].find(isReadableElement) || document.querySelector('main, [role="main"]');
  }

  // 只读遍历可见文本并保留块级换行，避免 innerText 混入论坛反复制字符。
  function visibleText(root) {
    const chunks = [];

    function visit(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        chunks.push(node.nodeValue || '');
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || isIgnoredTextElement(node)) return;
      if (node.tagName === 'BR') {
        chunks.push('\n');
        return;
      }

      const isBlock = TEXT_BLOCK_TAGS.has(node.tagName);
      if (isBlock) chunks.push('\n');
      for (const child of node.childNodes) visit(child);
      if (isBlock) chunks.push('\n');
    }

    visit(root);
    return chunks
      .join('')
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  // 收集锚点后方的同一段文字，使“点击下载 提取码: abcd”能与 href 正确关联。
  function anchorContext(anchor) {
    const chunks = [];
    for (let node = anchor.nextSibling; node; node = node.nextSibling) {
      if (node.nodeType === Node.ELEMENT_NODE && (node.tagName === 'BR' || node.matches('a[href]'))) break;
      if (node.nodeType === Node.TEXT_NODE) chunks.push(node.nodeValue || '');
      else if (node.nodeType === Node.ELEMENT_NODE) chunks.push(visibleText(node));
    }
    const followingText = chunks.join(' ').trim();
    return followingText || visibleText(anchor.parentElement || anchor);
  }

  // 文本、网盘锚点和磁力统一限定在正文；无结果时不扩大到侧栏或评论。
  // 锚点 href 可能是跳转包装（out.php?url=编码/base64），使用 unwrapLink 还原。
  // 全程只读，不改动页面 DOM、不触发页面事件。
  function collectPageText(root = contentRoot()) {
    if (!root || !isReadableElement(root)) return '';
    const chunks = [visibleText(root)]; // 首段是正文可见文字，后续补全下载按钮的 href。
    for (const anchor of root.querySelectorAll('a[href]')) {
      if (!isReadableElement(anchor)) continue;
      // 磁力锚点可能只显示“下载”二字，读取实际 href。
      if (/^magnet:\?/i.test(anchor.href)) {
        chunks.push(anchor.href);
        continue;
      }
      const parsed = NSParser.unwrapLink(anchor.href);
      if (!parsed) continue;
      // PikPak 的规范地址不带查询参数，显式保留 href 中的提取码供后续暂存使用。
      const password = parsed.pwd ? ` 提取码：${parsed.pwd}` : '';
      chunks.push(`${NSParser.canonicalUrl(parsed, parsed.pwd)}${password} ${anchorContext(anchor)}`);
    }
    return chunks.join('\n');
  }

  // 购买核验只看首帖可见下载框；正文其他推荐、评论与“按钮消失”均不能证明已解锁。
  function purchaseBoxState() {
    const root = contentRoot(); // 首帖与普通文章沿用扫描边界。
    const boxes = [...(root?.querySelectorAll('.jnpar-pansell-wrap') || [])].filter(isReadableElement);
    if (boxes.length !== 1) return boxes.length || root?.closest('#postlist') ? 'unconfirmed' : null;
    const box = boxes[0]; // 缺失或多个可见下载框时不猜测。
    if ([...box.querySelectorAll('a.jnpar-buybtn')].some(isReadableElement)) return 'locked';
    const text = collectPageText(box);
    if (/购买后(?:才)?可(?:以)?查看/.test(text.replace(/\s+/g, ''))) return 'locked';
    return NSParser.extractLinks(text).length || NSParser.extractMagnetLinks(text).length ? 'unlocked' : 'unconfirmed';
  }

  // 磁力开关只控制返回类型，不改变正文边界；购买入口只读检测。
  function extractPage({ includeMagnets = false, verifyPurchase = false } = {}) {
    const text = collectPageText(); // 密码、网盘和磁力都只能来自同一正文。
    const links = NSParser.extractLinks(text);
    return { url: location.href, title: document.title, links,
      magnets: includeMagnets ? NSParser.extractMagnetLinks(text) : [],
      archivePwd: NSParser.extractResPwd(text) || '',
      purchaseRequired: !!global.NSPurchase?.inspect().available,
      ...(verifyPurchase && { purchaseBox: purchaseBoxState() }) };
  }
  global.NSPageExtractor = { collectPageText, extractPage, purchaseBoxState };
})(globalThis);
