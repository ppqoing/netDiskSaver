// 只在普通 PikPak 云盘页读取官网当前账号编号并在页面内散列；不会读取、保存或返回密码或令牌。
export async function pikpakSessionOnWebsite(){
  if(location.origin!=='https://mypikpak.com'||!['/drive/all','/drive/login'].includes(location.pathname))return null;
  const stores=document.getElementById('app')?.__vue_app__?.config?.globalProperties?.$pinia?._s;
  const user=stores?.get('userInfo');if(!user||user.userId==null)return null;
  const id=String(user.userId);
  if(!id||id==='0')return {ok:false,reason:'login_required',message:'请在 PikPak 官网登录后刷新状态'};
  if(location.pathname!=='/drive/all')return null; // 登录界面的残留账号编号不能当作已登录。
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode('netdisk-saver:pikpak:'+id));
  if(String(user.userId)!==id)return null;
  return {ok:true,key:Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join(''),message:'使用 PikPak 官网当前账号'};
}

// 临时后台页只执行上述固定的只读操作；超时、切换账号或用户接管标签时保守退出。
export function createPikpakSessionReader(browser,open,{readyMs=12000}={}){
  const url='https://mypikpak.com/drive/all', unknown=()=>({ok:false,reason:'unconfirmed',message:'无法确认 PikPak 登录状态，请打开官网后重新检测'});
  const belongs=address=>{try{const u=new URL(address);return u.origin==='https://mypikpak.com'&&['/drive/all','/drive/login'].includes(u.pathname);}catch{return false;}};
  let checking;
  async function read(){
    if(!browser.scripting?.executeScript)return unknown();
    const tab=await open({url,active:false}),id=tab?.id;
    if(!Number.isInteger(id))return unknown();
    let adopted=!!tab.active||!!tab.pinned||!!tab.incognito,timer;
    const activated=info=>{if(info.tabId===id)adopted=true;},end=Date.now()+readyMs;
    browser.tabs.onActivated?.addListener(activated);
    const deadline=new Promise(resolve=>{timer=setTimeout(()=>resolve(null),readyMs);});
    try{
      let guestObserved=false;
      while(Date.now()<end){
        const nowTab=await Promise.race([browser.tabs.get(id),deadline]);if(!nowTab)return unknown();
        adopted ||= !!nowTab.active || !!nowTab.pinned || !!nowTab.incognito;
        const actual=nowTab.pendingUrl||nowTab.url;
        if(nowTab.incognito || actual && actual!=='about:blank' && !belongs(actual)){adopted=true;return unknown();}
        if(belongs(actual)){
          const reply=await Promise.race([browser.scripting.executeScript({target:{tabId:id,frameIds:[0]},world:'MAIN',func:pikpakSessionOnWebsite}).catch(()=>null),deadline]);
          const value=reply?.[0]?.result;
          if(value?.ok && /^[a-f0-9]{64}$/.test(value.key))return value;
          if(value?.reason==='login_required'&&guestObserved)return value;
          guestObserved=value?.reason==='login_required';
        }
        if(Date.now()<end)await new Promise(resolve=>setTimeout(resolve,180));
      }
      return unknown();
    }finally{
      clearTimeout(timer);browser.tabs.onActivated?.removeListener(activated);
      const left=await browser.tabs.get(id).catch(()=>null),actual=left?.pendingUrl||left?.url;
      if(left&&!adopted&&!left.active&&!left.pinned&&!left.incognito&&(!actual||actual==='about:blank'||belongs(actual)))await browser.tabs.remove(id).catch(()=>{});
    }
  }
  return ()=>checking||=(read().catch(unknown).finally(()=>{checking=null;}));
}
