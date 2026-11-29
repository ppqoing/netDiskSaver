import {byteString} from '../lib/share-inventory.js';
import {availabilityIssue} from './public-share.js';
import {pikpakId,pikpakSharePath} from '../lib/pikpak-location.js';

// 分享首屏是官网公开的索引式 JSON；只取与当前网址相符的 share.data，不接触账号、口令或隐藏目录。
const SITE='https://mypikpak.com', MAX_HTML=4*1024*1024;
const unknown=()=>({ok:false,status:'unconfirmed',message:'未从 PikPak 官网取得可核对的公开清单'});
function shareMetadata(html,parsed) {
  const match=html.match(/<script\b(?=[^>]*\bid=["']__NUXT_DATA__["'])(?=[^>]*\btype=["']application\/json["'])[^>]*>([\s\S]*?)<\/script>/i);
  if(!match)return null;
  const rows=JSON.parse(match[1]);
  if(!Array.isArray(rows)||rows.length>200000)return null;
  // 只解析指定字段和 Vue 的两种引用包装，不执行页面脚本，不还原整份站点状态。
  const at=index=>Number.isInteger(index)&&index>=0&&index<rows.length?rows[index]:undefined;
  const unwrap=index=>{const v=at(index);return Array.isArray(v)&&['Reactive','ShallowReactive'].includes(v[0])?at(v[1]):v;};
  const doc=unwrap(0), path=at(doc?.path)?.split?.(/[?#]/)[0]?.replace(/\/$/,'')||'',base=pikpakSharePath(parsed);
  if(parsed.folderPath?path!==base:path!==base&&!path.startsWith(base+'/'))return null;
  const state=at(unwrap(doc.pinia)?.share),data=at(state?.data);
  if(!data||typeof data!=='object')return null;
  const status=at(data.share_status);
  if(status!=='OK')return {status};
  let list=data,title=at(data.title),count=at(data.file_num),directory='';
  if(parsed.folderPath){
    // 官网首屏已包含当前目录的真实面包屑和子清单。不能用顶层的 file_num 或同名子目录替代。
    const dirs=at(state.dirs)?.map?.(r=>at(r));
    if(!Array.isArray(dirs)||dirs.length!==parsed.folderPath.split('/').length||
       !dirs.every((d,i)=>pikpakId(at(d?.id))&&(!i||at(d.parent_id)===at(dirs[i-1].id))))return null;
    const tip=dirs.at(-1),details=at(state.detail);directory=at(tip.id);title=at(tip.name);
    if(!details||!Object.hasOwn(details,directory)||typeof title!=='string'||!title)return null;
    list=at(details[directory]);if(at(list?.share_status)!=='OK'||!Array.isArray(at(list?.files)))return null;
    count=at(list.next_page_token)===''?at(list.files).length:null;
  }
  const files=at(list.files),items=Array.isArray(files)?files.map(ref=>{const f=at(ref);return {id:at(f?.id),name:at(f?.name),kind:at(f?.kind),bytes:byteString(at(f?.size)),parent:at(f?.parent_id)};}):[];
  if(directory&&items.some(f=>f.parent!==directory))return null;
  return {status,title,count,cursor:at(list.next_page_token),items};
}

// 共用取消与读正文的时限；流式限制网页大小，不把数百个页面保留在浏览器内存里。
async function fetchPage(url,signal) {
  const controller=new AbortController(),abort=()=>controller.abort(),timer=setTimeout(abort,10000);
  signal?.addEventListener('abort',abort,{once:true}); if(signal?.aborted)abort();
  try {
    const r=await fetch(url,{credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',signal:controller.signal});
    if(!r.ok||!r.body||Number(r.headers.get('content-length'))>MAX_HTML || !r.headers.get('content-type')?.includes('text/html')){
      await r.body?.cancel();return '';
    }
    const reader=r.body.getReader(),decoder=new TextDecoder();let length=0,html='';
    try {while(true){const {done,value}=await reader.read();if(done)return html+decoder.decode();length+=value.byteLength;
      if(length>MAX_HTML){await reader.cancel();return '';}html+=decoder.decode(value,{stream:true});}}
    finally{reader.releaseLock();}
  } finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);}
}

// 无凭据验证公开分享；只有数量、游标、唯一文件 ID 和精确字节数都对得上才报完整大小。
export async function readPikpakPublicShare(parsed,{signal}={}) {
  const requested=pikpakSharePath(parsed);
  if(parsed?.platform!=='pikpak'||!requested)return unknown();
  try{
    const url=new URL(requested,SITE);if(parsed.pwd)url.searchParams.set('pwd',parsed.pwd);
    const data=shareMetadata(await fetchPage(url,signal),parsed);
    if(!data)return unknown();
    if(data.status!=='OK'){
      if(data.status==='PASS_CODE_EMPTY'&&parsed.pwd)return unknown();
      const issue=availabilityIssue(data.status,parsed.pwd);
      return issue.status==='unconfirmed'?unknown():issue;
    }
    const {items}=data,n=Number(data.count);
    if(!items.length||!items.every(f=>typeof f.id==='string'&&f.id&&typeof f.name==='string'&&f.name&&['drive#folder','drive#file'].includes(f.kind))||
      new Set(items.map(f=>f.id)).size!==items.length)return unknown();
    const total=data.count!=null&&String(data.count)!==''&&Number.isSafeInteger(n)&&n>=items.length?n:null;
    const known=items.filter(f=>f.kind==='drive#file'&&f.bytes!==null);
    const complete=total===items.length&&data.cursor===''&&known.length===items.length;
    const title=(parsed.folderPath||items.length>1) && typeof data.title==='string' && data.title ? data.title : items[0].name;
    return {ok:true,status:'valid',message:'PikPak 官网已显示分享文件',title:title.slice(0,250),
      count:total??undefined,size:{status:complete?'complete':known.length?'partial':'unknown',bytes:known.reduce((sum,f)=>sum+BigInt(f.bytes),0n).toString(),
        unknownCount:complete?0:Math.max(1,(total??items.length)-known.length)}};
  }catch{return unknown();}
}
