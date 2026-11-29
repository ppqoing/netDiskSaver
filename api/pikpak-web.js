import {pikpakSharePath} from '../lib/pikpak-location.js';
// 只在自建的官网页运行，不复制会话凭据、下载资源或重放网络请求。所有写入均来自官网自己的可见保存按钮。
export async function pikpakPageCommand(input){
  const {op,shareId='',folderPath='',owner='',deadline,ids=[]}=input,fail=code=>({ok:false,code});
  const valid=id=>typeof id==='string'&&/^[\w-]{1,256}$/.test(id)&&!['__proto__','prototype','constructor'].includes(id);
  const part=name=>typeof name==='string'&&name&&name!=='.'&&name!=='..'&&!/[\/\\\u0000]/.test(name);
  const path=location.pathname.replace(/\/$/,''),base='/s/'+shareId;
  const here=()=>location.origin==='https://mypikpak.com'&&(shareId
    ? location.pathname.replace(/\/$/,'')===path&&(folderPath?path===base+'/'+folderPath:path===base||path.startsWith(base+'/')&&path.slice(base.length+1).split('/').every(valid))
    : ['/drive/all','/drive/login'].includes(location.pathname));
  if(!here()||Date.now()>=deadline)return fail('changed');
  const globals=document.getElementById(shareId?'__pikcloud':'app')?.__vue_app__?.config?.globalProperties,stores=globals?.$pinia?._s;
  const user=stores?.get('userInfo'),share=shareId&&stores?.get('share');
  if(!user||shareId&&!share?.data?.share_status)return fail('loading');
  const subject=()=>String(user.userId??''); // 两种官网页均提供这个编号；不读取登录凭据。
  const id=subject(),loggedIn=!!id && id!=='0' && location.pathname!=='/drive/login';
  const key=loggedIn?Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode('netdisk-saver:pikpak:'+id))),v=>v.toString(16).padStart(2,'0')).join(''):'';
  const current=()=>here()&&Date.now()<deadline&&subject()===id;
  if(!current()||owner&&owner!==key)return fail('changed');
  const issue=raw=>{const s=String(raw?.share_status||raw?.error||'');return /^PASS_CODE_(EMPTY|REQUIRED)$/.test(s)?'code':/^PASS_CODE_(ERROR|INVALID)$/.test(s)?'wrong_code':'incomplete';};
  // 网址段是官网编码的导航标识。真实文件 ID 来自当前面包屑，并须与详情表、可见子项的父级吻合。
  function folderView(){
    if(!share||path===base||share.data.share_status!=='OK'||globals?.$route?.path&&globals.$route.path.replace(/\/$/,'')!==path)return null;
    const segments=path.slice(base.length+1).split('/'),trail=share.dirs;
    if(segments.length>32||!segments.every(valid)||!Array.isArray(trail)||trail.length!==segments.length||
       !trail.every((d,i)=>valid(d?.id)&&part(d.name)&&(!i||d.parent_id===trail[i-1].id))||new Set(trail.map(d=>d.id)).size!==trail.length)return null;
    const tip=trail.at(-1),detail=Object.hasOwn(share.detail||{},tip.id)&&share.detail[tip.id],visible=share.curDirFiles;
    if(!Array.isArray(detail?.files)||!Array.isArray(visible)||detail.share_status&&detail.share_status!=='OK'||
       !visible.every(f=>valid(f?.id)&&f.parent_id===tip.id)||new Set(visible.map(f=>f.id)).size!==visible.length)return null;
    return {tip,depth:trail.length,visible};
  }
  if(op==='session'){
    if(share&&path!==base&&share.data.share_status==='OK'&&!folderView())return fail('loading');
    return {ok:true,key,loggedIn};
  }
  // 只读返回官网公开的当前目录；匿名可核对范围，但不能选择、提交或查询个人云盘。
  if(op==='scope'&&share){
    if(share.data.share_status!=='OK')return fail(issue(share.data));
    const view=folderView();
    return view?{ok:true,folder:{id:view.tip.id,name:view.tip.name,kind:'folder',bytes:null}}:fail('folder_scope');
  }
  if(!loggedIn)return fail('login');
  try{
    if(op==='locate'&&!shareId){
      // 走官网的服务器面包屑操作，不在全盘搜同名文件；来源、实际文件 ID 和直接父级必须同时对得上。
      // 登录组件可能先到，目录组件后到；只在开始服务器查询之前短暂等待，不重新发起转存。
      let file=stores.get('file');
      while(current()&&typeof file?.getFolderCrumbsFromServer!=='function'){
        await new Promise(done=>setTimeout(done,Math.min(120,Math.max(1,deadline-Date.now()))));file=stores.get('file');
      }
      if(!valid(input.fileId)||!valid(input.parent)||typeof file?.getFolderCrumbsFromServer!=='function')return fail('incomplete');
      const chain=await file.getFolderCrumbsFromServer(input.fileId);
      if(!current()||!Array.isArray(chain)||chain.length<2||chain.length>128||chain.some(x=>!valid(x?.id)||!part(x.name))||
         new Set(chain.map(x=>x.id)).size!==chain.length||chain.at(-1).id!==input.fileId||chain.at(-2).id!==input.parent)return fail('incomplete');
      const actual=chain.at(-1),cached=file.getFileById?.(input.fileId,true);
      if(cached&&(cached.trashed||cached.parent_id!=null&&cached.parent_id!==input.parent||
        cached.kind&&cached.kind!=='drive#'+input.kind||input.kind==='file'&&input.bytes!=null&&cached.size!=null&&String(cached.size)!==input.bytes))return fail('incomplete');
      // 名字可能被官网加上重名后缀，定位以新文件 ID 为准。不知道首个目录是否在根下时，只显示已确认的直接父目录。
      const root=file.getFileById?.(chain[0].id,true);
      const path=root?.parent_id===''?'/'+chain.slice(0,-1).map(x=>x.name).join('/'):'';
      return {ok:true,fileId:actual.id,name:actual.name,parent:input.parent,parentName:chain.at(-2).name,path};
    }
    if(!share)return fail('incomplete');
    if(op==='page'){
      const {cursor='',pwd=''}=input;
      const parent=input.childrenOfView?folderView()?.tip.id:input.parent||'';
      if(input.childrenOfView&&!parent)return fail('folder_scope');
      let data=share.data;
      if(parent){
        if(!valid(parent)||data.share_status!=='OK')return fail(issue(data));
        const cache=share.detail?.[parent],previous=cursor&&Array.isArray(cache?.files)?new Set(cache.files.map(f=>f.id)):null;
        if(cursor&&(!previous||cache.next_page_token!==cursor))return fail('incomplete');
        if(cursor||!Array.isArray(cache?.files)){
          const res=await share.setShareDetail({share_id:shareId,parent_id:parent,page_token:cursor,pass_code_token:data.pass_code_token||'',limit:100});
          if(res?.error?.value||res?.error&&!('value' in Object(res.error)))return fail('incomplete');
        }
        data=share.detail?.[parent];if(!Array.isArray(data?.files)||share.data.share_status!=='OK')return fail('incomplete');
        // 官网会重新排序累计清单；按 ID 取新页，不能按原长度切片。
        if(previous)data={...data,files:data.files.filter(f=>!previous.has(f.id))};
        if(data.files.some(f=>f.parent_id!=null&&f.parent_id!==parent))return fail('folder_scope');
      }else if(cursor||data.share_status!=='OK'&&pwd){
        const res=await share.setShare({share_id:shareId,page_token:cursor,pass_code:pwd,limit:100});
        if(res?.error?.value)return fail(issue(res.error.value));data=res?.data?.value;
      }
      if(!current()||!data||data.share_status&&data.share_status!=='OK'||!parent&&data.share_status!=='OK')return fail(issue(data));
      if(!Array.isArray(data.files)||typeof (data.next_page_token??'')!=='string'||data.files.length>=100&&data.next_page_token==null)return fail('incomplete');
      const items=[];for(const f of data.files){
        if(!valid(f?.id)||!part(f.name)||!['drive#file','drive#folder'].includes(f.kind)||f.trashed||f.phase&&f.phase!=='PHASE_TYPE_COMPLETE')return fail('incomplete');
        const v=f.size,bytes=typeof v==='string'&&/^\d+$/.test(v)||Number.isSafeInteger(v)&&v>=0?String(v):null;
        items.push({id:f.id,name:f.name,kind:f.kind==='drive#file'?'file':'folder',bytes});
      }
      return {ok:true,items,nextCursor:data.next_page_token||'',count:!parent&&/^\d{1,9}$/.test(String(data.file_num))?Number(data.file_num):null};
    }
    if(!['prepare','restore'].includes(op)||ids.length!==1||!valid(ids[0])||share.data.share_status!=='OK')return fail('incomplete');
    const source=ids[0],wait=ms=>new Promise(done=>setTimeout(done,ms));
    const roots=share.data.files||[],view=folderView(),nested=path!==base;
    if(nested&&!view)return fail('folder_scope');
    // 官网会自动进入唯一顶层文件夹，父项不在自己的列表里。只有能证明整个分享恰好就是它，才允许原生“保存全部”。
    const soleFolder=nested&&view.depth===1&&view.tip.id===source&&roots.length===1&&roots[0].id===source&&
      roots[0].kind==='drive#folder'&&String(share.data.file_num)==='1'&&share.data.next_page_token==='';
    if(!soleFolder&&!(nested?view.visible:roots).some(f=>f.id===source))return fail('source_outside');
    if(share.restoreResult?.status!=='UNKNOWN'||share.restoreCache?.savedIds?.includes(source))return fail('already');
    if(soleFolder&&(share.selectedIds?.length||share.restoreCache?.savedIds?.length))return fail('already');
    if(!soleFolder){share.setSelectedIds([source]);await Promise.resolve();}
    const selected=()=>soleFolder?share.selectedIds?.length===0:share.selectedIds?.length===1&&share.selectedIds[0]===source;
    const visibleIds=soleFolder?view.visible.map(f=>f.id):[]; // 官网在目录页可能将可见子项记为已保存，而新副本仍对应唯一顶层文件夹。
    const buttons=[...document.querySelectorAll('button.restore-btn')].filter(b=>{
      const label=b.textContent.trim(),style=getComputedStyle(b);
      return b.isConnected&&!b.disabled&&b.getAttribute('aria-disabled')!=='true'&&b.getClientRects().length&&style.visibility!=='hidden'&&style.display!=='none'&&
        (/^(?:保存|儲存|儲存選取).{0,14}(?:我的\s*)?PikPak$/i.test(label)||/^Save (?:selected (?:items|files) |all files )?to (?:my )?PikPak$/i.test(label))&&
        (soleFolder?/(?:全部|所有|\ball\b)/i.test(label):!/(?:全部|所有|\ball\b)/i.test(label)||!nested&&roots.length===1&&String(share.data.file_num)==='1'&&!share.data.next_page_token);
    });
    if(!current()||!selected()||buttons.length!==1)return fail('button');
    if(op==='prepare')return {ok:true};
    const prior=new Set(performance.getEntriesByType('resource').map(x=>x.name)),start=performance.now?.()??0;
    buttons[0].click(); // 仅此处提交一次；此后只观察官网自己更新的结果。
    while(current()){
      const result=share.restoreResult;
      if(result?.status==='FAILED')return fail('rejected');
      if(result?.status==='SUCCEED'){
        const saved=share.restoreCache?.savedIds,allVisible=soleFolder&&visibleIds.length>0&&Array.isArray(saved)&&saved.length===visibleIds.length&&
          (()=>{const unique=new Set(saved);return unique.size===saved.length&&visibleIds.every(id=>unique.has(id));})();
        const oneSource=Array.isArray(saved)&&saved.length===1&&saved[0]===source;
        if(!(oneSource||allVisible)||!valid(result.parentId)||!Array.isArray(result.fileIds)||result.fileIds.length!==1||!valid(result.fileIds[0])||result.fileIds[0]===source||result.fileIds[0]===result.parentId)return fail('unconfirmed');
        // 任务号只是诊断线索。取本次新增的官网任务地址，不读取请求头、正文或浏览器存储。
        const tasks=performance.getEntriesByType('resource').filter(e=>e.startTime>=start&&!prior.has(e.name)).flatMap(e=>{
          try{const u=new URL(e.name),m=u.pathname.match(/^\/drive\/v1\/tasks\/([\w-]{1,256})$/);
            return /^https:\/\/api-drive\.mypikpak\.(?:com|net)$/.test(u.origin)&&m?[m[1]]:[];}catch{return [];}
        });
        return {ok:true,parent:result.parentId,copies:[result.fileIds[0]],taskId:new Set(tasks).size===1?tasks[0]:''};
      }
      await wait(Math.min(140,Math.max(1,deadline-Date.now())));
    }
    return fail('unconfirmed');
  }catch{return fail('unconfirmed');}
}

// 每次使用临时后台页。绝不重新调用写动作；用户接管的标签和跳到其他地址的标签不关闭。
export function createPikpakBridge(browser,open,{readyMs=15000,callMs=12000,saveMs=34000,totalMs=85000}={}){
  const messages={login:'请在普通窗口登录 PikPak',changed:'PikPak 账号或页面已改变，请重新校验',button:'未找到可用的官网保存按钮，未替你确认登录、解压或付费',already:'官网显示已有保存结果，未重复提交',
    folder_scope:'官网目录与原分享路径不符，未点击保存',source_outside:'当前官网目录找不到已校验的项目，未点击保存',
    code:'需要 PikPak 提取码',wrong_code:'PikPak 提取码错误',incomplete:'未取得可核对的官网文件或目录信息',rejected:'PikPak 官网未完成保存，请查看网页提示',unconfirmed:'未取得可核对的官网结果'};
  const error=code=>Object.assign(Error(messages[code]||messages.unconfirmed),{reason:code==='changed'?'session_changed':code});
  return async function withPage(parsed,work,{signal}={}){
    const sid=parsed?.shareId||'',folderPath=parsed?.folderPath||'',requested=parsed?pikpakSharePath(parsed):'/drive/all';
    if(!requested)throw error('changed');
    const base='https://mypikpak.com'+requested;
    const belongs=address=>{try{const u=new URL(address),p=u.pathname.replace(/\/$/,'');return u.origin==='https://mypikpak.com'&&(sid?p===requested||!folderPath&&p.startsWith(requested+'/')&&p.slice(requested.length+1).split('/').every(v=>/^[\w-]{1,256}$/.test(v)):['/drive/all','/drive/login'].includes(p));}catch{return false;}};
    const tab=await open({url:base+(sid&&parsed.pwd?'?pwd='+encodeURIComponent(parsed.pwd):''),active:false}),tid=tab?.id;
    if(!Number.isInteger(tid))throw error('changed');
    let adopted=!!(tab.active||tab.pinned||tab.incognito);const end=Date.now()+totalMs;
    const activated=i=>{if(i.tabId===tid)adopted=true;};browser.tabs.onActivated?.addListener(activated);
    async function call(op,args={},limit=op==='restore'?saveMs:callMs){
      signal?.throwIfAborted();const deadline=Math.min(end,Date.now()+limit);let timer;
      if(Date.now()>=deadline||adopted)throw error('changed');
      try{
        const live=await browser.tabs.get(tid);adopted ||= !!(live.active||live.pinned||live.incognito);
        if(adopted||!belongs(live.pendingUrl||live.url))throw error('changed');
        const rows=await Promise.race([browser.scripting.executeScript({target:{tabId:tid,frameIds:[0]},world:'MAIN',func:pikpakPageCommand,args:[{...args,op,shareId:sid,folderPath,deadline}]}),
          new Promise((_,reject)=>{timer=setTimeout(()=>reject(error('unconfirmed')),Math.max(1,deadline-Date.now()));})]);
        const r=rows?.[0]?.result;if(!r?.ok)throw error(r?.code||'loading');return r;
      }finally{clearTimeout(timer);}
    }
    try{
      const ready=Math.min(end,Date.now()+readyMs);let guestAt;
      while(Date.now()<ready){
        signal?.throwIfAborted();const t=await browser.tabs.get(tid),address=t.pendingUrl||t.url;
        if(t.active||t.pinned||t.incognito||address&&address!=='about:blank'&&!belongs(address)){adopted=true;throw error('changed');}
        if(belongs(address)){
          let session;try{session=await call('session',{},ready-Date.now());}catch(e){if(e.reason==='session_changed')throw e;}
          if(session?.loggedIn)return await work(call,session);
          if(session){guestAt??=Date.now();if(new URL(address).pathname==='/drive/login'||Date.now()-guestAt>=Math.min(6000,readyMs/2))throw error('login');}
        }
        await new Promise(done=>setTimeout(done,200));
      }throw error(guestAt!==undefined?'login':'incomplete');
    }finally{
      browser.tabs.onActivated?.removeListener(activated);const t=await browser.tabs.get(tid).catch(()=>null),a=t?.pendingUrl||t?.url;
      if(t&&!adopted&&!t.active&&!t.pinned&&!t.incognito&&(!a||a==='about:blank'||belongs(a)))await browser.tabs.remove(tid).catch(()=>{});
    }
  };
}
