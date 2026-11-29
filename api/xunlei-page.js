// 只在迅雷官网顶层运行。此函数由浏览器序列化，不能依赖模块变量；只返回业务白名单，不读取账号令牌。
export async function xunleiPageCommand(input) {
  const fail=code=>({ok:false,code}); // 不把官网异常正文、请求头或临时口令带出网页。
  const {op,shareId='',owner='',parent='',cursor='',deadline}=input;
  const allowed=()=>location.origin==='https://pan.xunlei.com' && (!shareId || location.pathname==='/s/'+shareId);
  if(!allowed() || Date.now()>=deadline) return fail('page_changed');
  const store=globalThis.$nuxt?.$store;
  const user=()=>store?.state?.users?.curUser?.userId;
  if(!store?.dispatch || store.state.users?.isCheckingLogin || store.state.users?.loginInitializationFailed || user()==null) return fail('loading');
  const account=String(user()); // 仅用站内用户编号在本页计算账号指纹，绝不返回原编号。
  const loggedIn=!!account && account!=='0';
  const key=loggedIn ? Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode('netdisk-saver:xunlei:'+account))),v=>v.toString(16).padStart(2,'0')).join('') : '';
  const current=()=>allowed() && Date.now()<deadline && String(user())===account && !store.state.users.isCheckingLogin;
  if(!current() || owner && owner!==key) return fail('session_changed');
  if(op==='session') return {ok:true,loggedIn,key};
  if(!['share','list','checkSave','mkdir','restore'].includes(op)) return fail('unsupported');
  if(op!=='share' && !loggedIn) return fail('login_required');
  const idOk=id=>typeof id==='string' && id.length>0 && id.length<=256 && !/[\s/\\]/.test(id);
  const nameOk=s=>typeof s==='string' && !!s && s.length<=255 && !/[\/\\\u0000]/.test(s) && s!=='.' && s!=='..';
  const item=f=>{ // 从官网原始条目摘取核对目标文件所需的最少字段。
    if(!idOk(f?.id) || !nameOk(f.name) || !['drive#file','drive#folder'].includes(f.kind)) throw Error('incomplete');
    const size=f.size, bytes=(typeof size==='string' && /^\d+$/.test(size) || Number.isSafeInteger(size) && size>=0) ? String(size) : null;
    return {id:f.id,name:f.name,kind:f.kind==='drive#folder'?'folder':'file',bytes,
      restricted:!!(f.space || f.params?.public_share_tag || f.folder_type && f.folder_type!=='NORMAL' && f.folder_type!=='FOLDER_TYPE_NORMAL')};
  };
  const issue=raw=>{ // 只返回可公开的错误类别，验证码、限制等绝不猜成失效。
    const s=[raw?.share_status,raw?.error,raw?.error_description,raw?.message].filter(x=>typeof x==='string').join(' ');
    if(/pass_?code_(?:empty|required|error|invalid)|提取码.{0,4}(?:错误|必填)/i.test(s)) return input.pwd?'incorrect_code':'missing_code';
    if(/share_not_found|\b(?:EXPIRED|DELETED|CANCELED|CANCELLED)\b|分享已(?:失效|取消|过期)/i.test(s)) return 'unavailable';
    if(/unauthenticated|login_required|未登录/i.test(s)) return 'login_required';
    return 'unconfirmed';
  };
  try {
    const share=store.state.share,drive=store.state.drive; // 仅调用官网当前页面自身使用的命名业务动作。
    if(op==='share') {
      if(!shareId || !share) return fail('incomplete');
      const params={share_id:shareId,limit:100,keyword:'',scene:'NORMAL',page_token:cursor,pass_code_token:share.shareInfo?.passCodeToken || ''};
      if(parent) params.parent_id=parent; else params.pass_code=input.pwd || '';
      const result=await store.dispatch(parent?'share/getDetail':'share/getShare',{params,withCredentials:loggedIn,show:false});
      if(!current()) return fail('session_changed');
      if(!result || result.error || share.riskTimeoutReject || share.shareViewRiskErrorDescription || (result.share_status || (parent?'OK':''))!=='OK') return fail(issue(result));
      if(!Array.isArray(result.files) || result.files.some(f=>f?.phase && f.phase!=='PHASE_TYPE_COMPLETE') ||
        result.files.length>=100 && result.next_page_token==null) return fail('incomplete');
      const total=String(result.file_num??result.file_count??'');
      return {ok:true,items:result.files.map(item),nextCursor:result.next_page_token || '',count:/^\d{1,9}$/.test(total)?Number(total):null,
        title:typeof result.share_title==='string'?result.share_title.slice(0,250):''};
    }
    if(store.state.safebox?.isIn || !drive) return fail('unsupported');
    if(op==='list') {
      if(parent && !idOk(parent) || !['done','all'].includes(drive.curFilter || 'done')) return fail('incomplete');
      const route='netdisk-saver:'+parent, previous=cursor?drive.lists?.[route]:[]; // 专用名单键，不覆盖用户正在查看的文件夹列表。
      if(!Array.isArray(previous) || cursor && (drive.parentId!==parent || drive.pageToken!==cursor)) return fail('incomplete');
      const offset=previous.length;
      const result=await store.dispatch('drive/getFiles',{parent_id:parent,page_token:cursor,limit:100,route});
      const ids=drive.lists?.[route];
      if(!current()) return fail('session_changed');
      if(result!=='success' || !Array.isArray(ids) || ids.length<offset || drive.parentId!==parent || typeof drive.hasMore!=='boolean' ||
        drive.hasMore!==!!drive.pageToken) return fail('incomplete');
      const files=ids.slice(offset).map(id=>drive.all?.[id]);
      if(files.some(f=>!f || f.trashed || f.parent_id!=null && f.parent_id!==parent)) return fail('incomplete');
      return {ok:true,items:files.map(item),nextCursor:drive.pageToken || ''};
    }
    if(!shareId || !owner || !current()) return fail('session_changed');
    const info=share?.shareInfo;
    if(info?.shareStatusName!=='OK' || store.getters?.['share/kocVersion']==='v2' ||
      String(info.restoreCountLeft)==='0' || share.restoring) return fail('restricted');
    if(op==='checkSave') return {ok:true};
    if(op==='mkdir') {
      if(!nameOk(input.name) || parent && !idOk(parent)) return fail('incomplete');
      const r=await store.dispatch('drive/addNewFolder',{parentId:parent,name:input.name});
      if(!current()) return fail('session_changed');
      const f=item(r?.file);
      if(f.kind!=='folder' || f.restricted || f.name!==input.name || r.file.parent_id!==parent) return fail('incomplete');
      return {ok:true,id:f.id};
    }
    const ids=input.ids;
    if(!Array.isArray(ids) || !ids.length || ids.length>2 || !ids.every(idOk) || new Set(ids).size!==ids.length ||
      parent && !idOk(parent) || !current()) return fail('restricted');
    // 复用网页已获授权的分享访问凭据，仅在本次官网调用内使用；未提供构造任意请求的入口。
    const r=await store.dispatch('share/postRestore',{parent_id:parent,share_id:shareId,pass_code_token:info.passCodeToken || '',
      ancestor_ids:[],file_ids:ids,specify_parent_id:true});
    const count=String(r?.params?.total_count??'');
    return {ok:true,complete:current() && r?.share_status==='OK' && r.restore_status==='RESTORE_COMPLETE' &&
      r.file_id===parent && idOk(r.restore_task_id) && /^\d+$/.test(count) && Number(count)===ids.length};
  } catch(error) { return fail(issue(error)); }
}

// 对官网适配失败给出可执行提示；不让第三方异常或 URL 中的秘密进入日志。
const messages={login_required:'请在设置中打开迅雷官网，登录后重试',session_changed:'迅雷账号或页面已改变，请重新校验后保存',
  missing_code:'缺提取码，请填写后重试',incorrect_code:'迅雷提取码错误',unavailable:'迅雷分享已失效',
  restricted:'迅雷当前分享不允许指定目录转存，请在官网核对限制',incomplete:'未取得完整的迅雷文件或目录清单',
  page_changed:'迅雷页面已跳转或超时，请在官网核对',unsupported:'当前迅雷页面不支持此操作',unconfirmed:'迅雷官网未能确认本次操作，请核对官网提示'};
function pageError(code) {return Object.assign(new Error(messages[code] || messages.unconfirmed),{reason:code});}

// 每个操作使用自己创建的后台页，不复用或关闭用户的页签；只重试只读就绪检查，不重放业务动作。
export function createXunleiPageBridge(browser,open,{readyMs=18000,callMs=18000,totalMs=90000}={}) {
  return async function withPage(parsed,work,{signal}={}) {
    if(!browser.scripting?.executeScript) throw pageError('unsupported');
    const shareId=parsed?.shareId || '';
    if(parsed && !/^[\w-]{1,256}$/.test(shareId)) throw pageError('unsupported');
    const base='https://pan.xunlei.com'+(shareId?'/s/'+shareId:'/'),url=base+(shareId && parsed.pwd?'?pwd='+encodeURIComponent(parsed.pwd):'');
    const until=Date.now()+totalMs; // 大分享的所有分页和目录操作共用时限。
    const belongs=actual=>{try{return shareId?actual.split(/[?#]/)[0]===base:new URL(actual).origin==='https://pan.xunlei.com';}catch{return false;}};
    const tab=await open({url,active:false}),id=tab?.id;
    if(!Number.isInteger(id)) throw pageError('page_changed');
    let adopted=!!tab.active || !!tab.pinned;
    const changed=info=>{if(info.tabId===id)adopted=true;};
    browser.tabs.onActivated?.addListener(changed);
    // 为单次执行设截止时间；迟到的页面代码在发出写入前还会检查同一截止时间。
    async function invoke(op,args={},deadline=Date.now()+callMs) {
      signal?.throwIfAborted(); let timer;
      deadline=Math.min(deadline,until);if(Date.now()>=deadline) throw pageError('page_changed');
      try {
        const result=await Promise.race([browser.scripting.executeScript({target:{tabId:id,frameIds:[0]},world:'MAIN',
          func:xunleiPageCommand,args:[{...args,op,shareId,deadline}]}),
          new Promise((_,reject)=>{timer=setTimeout(()=>reject(pageError('page_changed')),Math.max(1,deadline-Date.now()));})]);
        const reply=result?.[0]?.result;
        if(!reply?.ok) throw pageError(reply?.code || 'unconfirmed');
        return reply;
      } catch(error){throw error?.reason?error:pageError('page_changed');}
      finally {clearTimeout(timer);}
    }
    try {
      const end=Math.min(Date.now()+readyMs,until);
      while(Date.now()<end) {
        signal?.throwIfAborted();
        const current=await browser.tabs.get(id), actual=current.pendingUrl || current.url || '';
        if(current.active || current.pinned) adopted=true;
        if(actual && actual!=='about:blank' && !belongs(actual)) {adopted=true;throw pageError('page_changed');}
        if(actual && actual!=='about:blank') {
          let session;
          try {session=await invoke('session',{},end);} catch(error){if(!['loading','page_changed'].includes(error.reason)) throw error;}
          if(session) return await work(invoke,session);
        }
        await new Promise(done=>setTimeout(done,200));
      }
      throw pageError('page_changed');
    } finally {
      const current=await browser.tabs.get(id).catch(()=>null);
      const last=current?.pendingUrl || current?.url;
      if(current && !adopted && !current.active && !current.pinned && (!last || last==='about:blank' || belongs(last))) await browser.tabs.remove(id).catch(()=>{});
      browser.tabs.onActivated?.removeListener(changed);
    }
  };
}
