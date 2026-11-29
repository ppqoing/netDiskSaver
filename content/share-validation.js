// 只在两家官网的顶层分享页响应扩展自己的只读查询，绝不读取账户令牌、求解验证码或触发保存。
(() => {
  if(window!==window.top) return;
  const visible = el=>el.getClientRects().length && getComputedStyle(el).visibility!=='hidden';
  function inspect(hasCode) {
    const body=document.body?.innerText || '';
    const fail=(status,message)=>({ok:false,status,message});
    const selectors='[role="alert"],.error,.error-message,.empty-state,.share-error,.pass-code,.passcode-form';
    const notice=[...document.querySelectorAll(selectors)].filter(visible).map(el=>el.innerText).join('\n');
    const input=[...document.querySelectorAll('input')].find(el=>visible(el) && /提取码|访问码|分享密码|pass.?code/i.test([el.placeholder,el.name,el.getAttribute('aria-label')].join(' ')));
    // 先找文件列表的真正行，不将页标题、广告、模板或单独的“转存”按钮视为成功。
    const file=[...document.querySelectorAll('[data-file-id] [title],.file-name,.file_name,[class*="file-name"],[class*="fileName"]')].find(el=>visible(el) && (el.title || el.innerText || '').trim() && !['文件名','文件名称'].includes((el.innerText || '').trim()));
    const messages=notice || body.split('\n').filter(line=>line.trim().length<85).join('\n');
    if(/验证码|人机验证|captcha|频繁|稍后重试/i.test(messages)) return fail('unconfirmed','官网要求验证或暂时限制访问，请打开分享页核对');
    if(/(?:分享|链接)(?:已被|已|被)?(?:取消|删除|失效|过期|不存在)/.test(messages)) return fail('unavailable','官网显示分享已失效');
    if(/(?:提取码|访问码|分享密码).{0,4}(?:错误|不正确)/.test(messages)) return fail(hasCode?'incorrect_code':'missing_code',hasCode?'提取码错误':'缺提取码');
    if(input) return fail(hasCode?'unconfirmed':'missing_code',hasCode?'官网仍要求手动验证提取码':'缺提取码，请补填后校验');
    if(file && !/^(?:文件名|文件名称|[*•·●\s]+)$/.test((file.title || file.innerText).trim()) && /文件名|文件大小|分享文件|保存到|转存|shared files/i.test(body)) return {ok:true,status:'valid',message:'官方分享页已显示文件',title:(file.title || file.innerText).trim().slice(0,250)};
    if(/请(?:先)?登录(?:后|以|再)|sign in to (?:view|access)/i.test(messages)) return fail('login_required','官网要求登录后查看');
    return {status:'loading'};
  }
  chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
    if(sender.id!==chrome.runtime.id || msg?.type!=='shareView.inspect' || !/^[\w-]{1,256}$/.test(msg.shareId || '')) return;
    const parts=location.pathname.split('/'); // 允许官网同一分享下自动打开的子目录，拒绝相似分享 ID。
    if(parts[1]!=='s' || parts[2]!==msg.shareId || (parts.length>3 && (location.hostname!=='mypikpak.com' || !parts.slice(3).every(k=>/^[\w-]{1,256}$/.test(k)))))return;
    reply(inspect(msg.hasCode)); return false;
  });
})();
