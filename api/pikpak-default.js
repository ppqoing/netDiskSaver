import {collectInventory,transferResult} from '../lib/share-inventory.js';
import {pikpakId,pikpakLocation,pikpakSharePath} from '../lib/pikpak-location.js';

// 官网每次勾选一个已验证的顶层项目；默认目录由官网返回，组目标绝不会用于建目录或搬动文件。
export function createPikpakDefaultProvider(withPage){
  const need=(session,key)=>{if(!session.loggedIn||!session.key)throw Error('请先在 PikPak 官网登录');
    if(key!==undefined&&session.key!==key)throw Object.assign(Error('PikPak 账号与原校验不符'),{reason:'session_changed'});return session.key;};
  const page=(call,p,owner,parent='',cursor='',childrenOfView=false)=>call('page',{owner,parent,cursor,pwd:p.pwd||'',childrenOfView});
  async function inspectShare(parsed,{signal}={}){
    return withPage(parsed,async(call,session)=>{
      const key=need(session);let declared=null;
      // 显式目录代表这个文件夹本身；用官网面包屑给出的真实 ID，绝不把网址目录段当作文件 ID。
      const scoped=parsed.folderPath?(await call('scope',{owner:key})).folder:null;
      if(parsed.folderPath&&(!pikpakId(scoped?.id)||scoped.kind!=='folder'||!scoped.name))throw Error('未能核对原链接指定的 PikPak 目录，未提交');
      const inventory=await collectInventory({signal,readPage:async({parentId,cursor})=>{
        if(scoped&&!parentId)return {items:[scoped],count:1,nextCursor:''};
        const part=await page(call,parsed,key,parentId,cursor);if(!parentId&&part.count!=null){if(declared!==null&&declared!==part.count)throw Error('PikPak 分享数量已变化');declared=part.count;}return part;
      }});
      const ok=inventory.inventoryComplete&&inventory.entries.length>0&&(declared===null||inventory.entries.length===declared);
      return {...inventory,ok,inventoryComplete:ok,inspectionKey:key,maxChunkSize:1,count:inventory.entries.length,title:inventory.entries[0]?.name||'',reason:ok?'':inventory.size.reason||'PikPak 分享清单不完整'};
    },{signal});
  }
  // 只读查询实际云盘文件，按官网返回的父/子 ID，而不是根据原帖标题猜路径。
  async function confirmChunk(parsed,receipt,{signal}={}){
    const pending=why=>transferResult('pending',receipt,why+'；不会重新提交转存。');
    const d=receipt?.destination;
    if(receipt?.platform!=='pikpak'||receipt.shareId!==parsed.shareId||(receipt.folderPath||'')!==(parsed.folderPath||'')||d?.mode!=='pikpak-default'||!pikpakId(d.fileId)||!pikpakId(d.parentId)||
       !/^[a-f0-9]{64}$/.test(receipt.inspectionKey||'')||receipt.expectedIds?.length!==1||!pikpakId(receipt.expectedIds[0]))return pending('缺少官网的实际文件位置，请在 PikPak 核对');
    try{return await withPage(null,async(call,session)=>{
      const owner=need(session,receipt.inspectionKey);
      const file=await call('locate',{owner,fileId:d.fileId,parent:d.parentId,kind:receipt.kind,bytes:receipt.bytes});
      if(file.fileId!==d.fileId||file.parent!==d.parentId)return pending('官网目标文件或直接父目录不符');
      const dest={...d,path:file.path||'',parentName:file.parentName||'',fileName:file.name||''};
      const next={...receipt,destination:dest};return transferResult('confirmed',next,pikpakLocation({platform:'pikpak',mode:'cloud',destination:dest}).label,1);
    },{signal});}catch{return pending('官网已给出保存线索，但还不能核对实际云盘位置');}
  }
  async function saveChunk(parsed,{entryIds,inspectionKey,signal},onCheckpoint=async()=>{}){
    if(!/^[a-f0-9]{64}$/.test(inspectionKey||'')||entryIds?.length!==1||!pikpakId(entryIds[0]))throw Error('请重新校验 PikPak 来源项目和账号');
    if(!pikpakSharePath(parsed))throw Error('PikPak 分享目录链接无效，未提交');
    // 普通子目录在上一级的实际列表中勾选，整文件夹保存；单一顶层目录由官网自动展开的情况交给页面命令。
    const parentView=parsed.folderPath?{...parsed,folderPath:parsed.folderPath.split('/').slice(0,-1).join('/')}:parsed;
    const source=entryIds[0],receipt={platform:'pikpak',shareId:parsed.shareId,...(parsed.folderPath&&{folderPath:parsed.folderPath}),inspectionKey,expectedIds:[source],taskId:'',destination:{mode:'pikpak-default',path:''}};
    const result=await withPage(parentView,async(call,session)=>{
      const owner=need(session,inspectionKey);
      // 在新页面重新定位来源。找到即停止翻页，避免改变正在显示的勾选页面。
      let found,cursor='',visits=0;const seen=new Set();
      do{
        if(seen.has(cursor)||++visits>1000)throw Error('PikPak 分页出现重复或超限');seen.add(cursor);
        const next=await page(call,parsed,owner,'',cursor,!!parentView.folderPath);found=next.items.find(x=>x.id===source);cursor=next.nextCursor;
      }while(!found&&cursor);
      if(!found||parsed.folderPath&&found.kind!=='folder')throw Error('上一级官网列表找不到已校验的项目，未提交 PikPak 转存');
      await call('prepare',{owner,ids:[source]});Object.assign(receipt,{kind:found.kind,bytes:found.bytes});
      await onCheckpoint(structuredClone(receipt));
      try{
        const outcome=await call('restore',{owner,ids:[source]});
        if(!pikpakId(outcome.parent)||outcome.copies?.length!==1||!pikpakId(outcome.copies[0]))throw Error();
        receipt.destination={mode:'pikpak-default',path:'',parentId:outcome.parent,fileId:outcome.copies[0]};
        receipt.taskId=pikpakId(outcome.taskId)?outcome.taskId:'';
        await onCheckpoint(structuredClone(receipt)); // 后台重启后可继续查真正的新文件；不再点保存。
        return null;
      }catch{return transferResult('pending',receipt,'官网保存结果待核对，未取得完整回执；不会重复提交。');}
    },{signal});
    return result||confirmChunk(parsed,receipt,{signal});
  }
  async function saveOne(parsed,_dir,_options,onWrite=()=>{}){
    const info=await inspectShare(parsed);if(!info.ok)throw Error(info.reason);
    let count=0,destination,submitted=false;
    for(const entry of info.entries){
      try{
        const r=await saveChunk(parsed,{entryIds:[entry.id],inspectionKey:info.inspectionKey},c=>{submitted=true;destination=c.destination;onWrite(c);});
        destination=r.receipt?.destination||destination;
        if(r.status!=='confirmed')return {ok:false,count,pending:true,retrySafe:false,destination,message:r.message};
        count+=r.confirmedCount;
      }catch(e){if(!submitted)throw e;return {ok:false,count,pending:true,retrySafe:false,destination,message:'部分项目已提交；请核对 PikPak 官网默认位置，不会重复保存'};}
    }
    return {ok:true,count,destination,message:pikpakLocation({platform:'pikpak',mode:'cloud',destination}).label};
  }
  async function verifySavedRow(parsed,row,{signal}={}){
    const chunks=row.chunks||[],confirmedIds=[],locations=[];
    if(!chunks.length||!chunks.some(c=>c.receipt||c.operationId))return {status:'not_submitted',confirmedIds,message:'没有 PikPak 云端提交记录'};
    // 检查整条分享而非仅检查现存的回执；一个副本不能证明两个不同的来源都已保存。
    const expected=new Set(row.expectedEntries?.length?row.expectedEntries.map(e=>e.id):chunks.flatMap(c=>c.entryIds||[]));
    const seenSources=new Set(),seenCopies=new Set();
    for(const chunk of chunks){
      signal?.throwIfAborted();
      const source=chunk.entryIds?.[0],receipt=chunk.receipt,copy=receipt?.destination?.fileId;
      if(chunk.entryIds?.length!==1||!expected.has(source)||receipt?.expectedIds?.[0]!==source||seenSources.has(source)||seenCopies.has(copy))continue;
      const result=await confirmChunk(parsed,receipt,{signal});
      if(result.status==='confirmed'){seenSources.add(source);seenCopies.add(copy);confirmedIds.push(source);locations.push(result.receipt.destination);}
    }
    const complete=confirmedIds.length>0&&confirmedIds.length===expected.size&&locations.length===chunks.length;
    return {status:complete?'confirmed':confirmedIds.length?'partial':'unconfirmed',confirmedIds,locations,destination:locations.at(-1),
      message:complete?'已在 PikPak 官网核对 '+confirmedIds.length+' 个实际文件的位置':'未能核对全部 PikPak 文件的实际位置；不会重新提交'};
  }
  return {inspectShare,saveChunk,saveOne,confirmChunk,verifySavedRow};
}
