import {byteString,collectInventory,readAllPages,transferResult} from '../lib/share-inventory.js';
import {inspectPublicShare} from './public-share.js';
import {pathParts} from '../lib/directory-list.js';

const CHUNK=2; // 实机回执覆盖两项同批转存；不假设站点接受无限数量。
const NEED_LOGIN='请先在设置中打开迅雷官网完成登录，再重试';
const UNCERTAIN='已尝试提交，迅雷未返回数量和目标都相符的完成回执；请核对目标目录，不会自动再转存。';

// 在同一官网会话读取分享、目录及回执；插件只持有规范化元数据，不持有网站登录凭据。
export function createXunleiProvider(withPage) {
  const readShare=(call,parsed,owner='',parent='',cursor='')=>call('share',{pwd:parsed.pwd || '',owner,parent,cursor});
  // 当官网给了清单总数，最后一页必须对得上。每次核验、提交各用独立的分页计数器。
  function sharePages(call,parsed,owner) {
    const counts=new Map();
    return async({parentId='',cursor=''})=>{
      const page=await readShare(call,parsed,owner,parentId,cursor), prior=counts.get(parentId) || {seen:0,expected:null};
      if(!parentId && page.count!=null) {
        if(prior.expected!==null && prior.expected!==page.count) throw Error('迅雷分享数量已变化，清单不完整');
        prior.expected=page.count;
      }
      prior.seen+=page.items.length;counts.set(parentId,prior);
      if(prior.expected!==null && (prior.seen>prior.expected || !page.nextCursor && prior.seen!==prior.expected)) throw Error('迅雷分享清单与声明的数量不一致');
      return page;
    };
  }
  const needOwner=(session,expected)=>{ // 批次绑定初次核验时的账号，重启或换号不串盘。
    if(!session.loggedIn || !session.key) throw Error(NEED_LOGIN);
    if(expected!==undefined && (!expected || session.key!==expected))
      throw Object.assign(Error('迅雷账号已变化，请重新校验后保存'),{reason:'session_changed'});
    return session.key;
  };
  async function checkLogin() {
    try { return await withPage(null,(_call,session)=>session.loggedIn?{ok:true,message:'使用官网当前登录账号'}:{ok:false,reason:'login_required',message:NEED_LOGIN}); }
    catch {return {ok:false,reason:'unconfirmed',message:'无法确认迅雷登录状态，请打开官网后重新检测'};}
  }
  // 公开元数据不够时，走正常官网的首屏只读动作；公开分享无需登录，校验不会创建目录或转存。
  async function inspectAvailability(parsed,{signal}={}) {
    const direct=await inspectPublicShare(parsed,{signal});
    if(!['unconfirmed','login_required'].includes(direct.status) || signal?.aborted) return direct;
    try { return await withPage(parsed,async(call,session)=>{
      const page=await readShare(call,parsed,session.key), files=page.items;
      if(!files.length) return {...direct,ok:false,status:'unconfirmed',message:'迅雷没有显示可核对的文件'};
      const count=page.count ?? (page.nextCursor?undefined:files.length);
      const complete=!page.nextCursor && count===files.length && files.every(f=>f.kind==='file' && byteString(f.bytes)!==null);
      const known=files.filter(f=>f.kind==='file' && byteString(f.bytes)!==null);
      const size={bytes:known.reduce((sum,f)=>sum+BigInt(f.bytes),0n).toString(),status:complete?'complete':known.length?'partial':'unknown',
        unknownCount:complete?0:Math.max(1,(count || files.length)-known.length)};
      return {ok:true,status:'valid',message:'迅雷官网已列出分享文件',title:page.title || files[0].name,count,size};
    },{signal}); } catch(error) {
      const status=['incorrect_code','missing_code','unavailable','login_required'].includes(error.reason)?error.reason:'unconfirmed';
      return {ok:false,status,message:error.message};
    }
  }
  async function inspectShare(parsed,{signal}={}) {
    try { return await withPage(parsed,async(call,session)=>{
      needOwner(session);
      let title='';
      const read=sharePages(call,parsed,session.key);
      const inventory=await collectInventory({signal,readPage:async({parentId,cursor})=>{
        const page=await read({parentId,cursor});
        if(!parentId && !cursor) title=page.title;
        return page;
      }});
      const ok=inventory.inventoryComplete && inventory.entries.length>0;
      return {...inventory,ok,title:title || inventory.entries[0]?.name || '',count:inventory.entries.length,maxChunkSize:CHUNK,
        inspectionKey:session.key,reason:ok?'':inventory.size.reason || '迅雷分享没有可转存的文件'};
    },{signal}); } catch(error) { return {ok:false,reason:error.message,inventoryComplete:false,entries:[]}; }
  }
  // 任何写入之前先完整列出父目录，单个精确匹配才复用；查目录模式从不创建目录。
  async function directory(call,owner,path,create=false) {
    const list=parent=>readAllPages(cursor=>call('list',{owner,parent,cursor}),f=>f.id);
    let parent='';
    for(const name of pathParts(path)) {
      const found=(await list(parent)).filter(f=>f.name===name);
      if(found.length>1 || found.length && (found[0].kind!=='folder' || found[0].restricted)) throw Error('迅雷目标路径重名、受限或不是普通文件夹');
      if(found.length) parent=found[0].id;
      else if(!create) return null;
      else parent=(await call('mkdir',{owner,parent,name})).id;
    }
    return create?parent:list(parent);
  }
  async function listSavedDirectory(path,{inspectionKey,signal}={}) {
    pathParts(path);
    return withPage(null,(call,session)=>directory(call,needOwner(session,inspectionKey),path),{signal});
  }
  async function saveChunk(parsed,{entryIds,dirPath,inspectionKey},onCheckpoint=async()=>{}) {
    pathParts(dirPath);
    if(!inspectionKey || !Array.isArray(entryIds) || !entryIds.length || entryIds.length>CHUNK || new Set(entryIds).size!==entryIds.length)
      throw Error('迅雷转存缺少已核对的账号或文件清单，请重新校验');
    return withPage(parsed,async(call,session)=>{
      const owner=needOwner(session,inspectionKey);
      const read=sharePages(call,parsed,owner);
      const roots=await readAllPages(cursor=>read({cursor}),f=>f.id);
      if(!entryIds.every(id=>roots.some(f=>f.id===id))) throw Error('迅雷分享文件已变化，未创建目录或提交转存，请重新校验');
      await call('checkSave',{owner});
      const parent=await directory(call,owner,dirPath,true);
      const receipt={platform:'xunlei',expectedIds:[...entryIds],destination:{path:dirPath}};
      await onCheckpoint(receipt); // 必须先持久记录。传输异常或后台退出时不允许重放。
      try {
        const result=await call('restore',{owner,parent,ids:entryIds});
        if(result.complete) return transferResult('confirmed',receipt,'迅雷已确认完成 '+entryIds.length+' 项转存',entryIds.length);
      } catch { /* 提交可能已经到达，不能仅凭连接断开就重试。 */ }
      return transferResult('pending',receipt,UNCERTAIN);
    });
  }
  // 单页和批次共用同一个检查点。前几段成功、后一段异常也绝不将整条链接标记可安全重试。
  async function saveOne(parsed,dirPath,_options,onWrite=()=>{}) {
    const info=await inspectShare(parsed);
    if(!info.ok) throw Error(info.reason);
    if(!info.inspectionKey) throw Error(NEED_LOGIN);
    let count=0;
    for(let i=0;i<info.entries.length;i+=CHUNK) {
      try {
        const r=await saveChunk(parsed,{dirPath,inspectionKey:info.inspectionKey,entryIds:info.entries.slice(i,i+CHUNK).map(f=>f.id)},onWrite);
        if(r.status!=='confirmed')return {ok:false,pending:true,retrySafe:false,count,message:UNCERTAIN};
        count+=r.confirmedCount;
      } catch(error) {if(!count)throw error; return {ok:false,pending:true,retrySafe:false,count,message:'已完成 '+count+' 项；其余未确认，请核对目录。'};}
    }
    return {ok:true,count};
  }
  return {checkLogin,inspectAvailability,inspectShare,listSavedDirectory,saveChunk,saveOne};
}
