// 分享接口只有外壳或无法返回清单时，在正常官方页面读取可见结果，不点按钮、不提交表单。
const sites={xunlei:'https://pan.xunlei.com',pikpak:'https://mypikpak.com'};
export async function readSharePage(parsed,browser,open,timeoutMs = 10000) {
  const site=sites[parsed.platform];
  if(!site || !/^[\w-]+$/.test(parsed.shareId)) throw new Error('不支持的分享页');
  const base=site+'/s/'+parsed.shareId, url=base+(parsed.pwd?'?pwd='+encodeURIComponent(parsed.pwd):'');
  // PikPak 可能把文件夹分享规范到 /s/同一分享/目录；必须逐段相等，绝不按网址前缀匹配其他分享。
  const belongs=address=>{try{const u=new URL(address);return u.origin===site && !u.username && !u.password &&
    (u.pathname==='/s/'+parsed.shareId || parsed.platform==='pikpak' && u.pathname.startsWith('/s/'+parsed.shareId+'/') &&
    u.pathname.slice(('/s/'+parsed.shareId+'/').length).split('/').every(part=>/^[\w-]{1,256}$/.test(part)));}catch{return false;}};
  const page=await open({url,active:false}), id=page?.id;
  if(!Number.isInteger(id)) throw new Error('未能打开官方分享页');
  let adopted=!!page.active || !!page.pinned, timer;
  const timeout={ok:false,status:'unconfirmed',message:'官方分享页未在时限内返回，不能确认可用'};
  const deadline=new Promise(resolve=>{timer=setTimeout(()=>resolve(timeout),timeoutMs);});
  const activated=info=>{if(info.tabId===id) adopted=true;}; // 用户切到检查页后，该页不再由插件关闭。
  browser.tabs.onActivated?.addListener(activated);
  try {
    const until=Date.now()+timeoutMs;
    do {
      const tab=await Promise.race([browser.tabs.get(id),deadline]);
      if(tab===timeout) return timeout;
      if(tab.active || tab.pinned) adopted=true;
      const actual=tab.pendingUrl || tab.url;
      if(actual && actual!=='about:blank' && !belongs(actual)) {adopted=true;break;}
      const answer=await Promise.race([browser.tabs.sendMessage(id,{type:'shareView.inspect',shareId:parsed.shareId,hasCode:!!parsed.pwd},{frameId:0}).catch(()=>null),deadline]);
      if(answer?.status && answer.status!=='loading') return answer;
      await new Promise(resolve=>setTimeout(resolve,350));
    } while(Date.now()<until);
    return {ok:false,status:'unconfirmed',message:'官方分享页未显示可核对的结果，请打开链接查看'};
  } finally {
    clearTimeout(timer);
    const tab=await browser.tabs.get(id).catch(()=>null);
    // 只关闭仍属于本次检查且未被使用的页签；切换到其他分享或登录页后不关闭。
    const last=tab?.pendingUrl||tab?.url;
    if(!adopted && tab && !tab.active && !tab.pinned && (!last || last==='about:blank' || belongs(last))) await browser.tabs.remove(id).catch(()=>{});
    browser.tabs.onActivated?.removeListener(activated);
  }
}
