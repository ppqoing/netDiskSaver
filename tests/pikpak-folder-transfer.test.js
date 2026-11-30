import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import '../lib/parser.js';
import {resourceKey} from '../batch/model.js';
import {createPikpakDefaultProvider} from '../api/pikpak-default.js';
import {pikpakPageCommand,createPikpakBridge} from '../api/pikpak-web.js';

// 还原实测结构：网址中的目录段不是业务文件 ID；面包屑用业务 ID，当前列表列的是其四个子项。
const rootUrl='https://mypikpak.com/s/share',token='opaque_route',childToken='other_route';
const link={platform:'pikpak',shareId:'share',folderPath:token,pwd:''};
const folder=(id,name,parent='')=>({id,name,parent_id:parent,kind:'drive#folder'});
const top=folder('folder-id','资源目录'),sub=folder('sub-id','所选子目录',top.id),neighbour=folder('neighbour','同级其他目录',top.id);
const files=parent=>[100,200,300,400].map((size,i)=>({id:'f'+i,name:'文件'+i,kind:'drive#file',parent_id:parent,size:String(size)}));
const listing=entries=>({share_status:'OK',files:entries,next_page_token:''});

test('PikPak 直接输入、正文扫描和批次去重保留目录，兄弟目录不合并',()=>{
  const a=rootUrl+'/'+token,b=a+'/'+childToken;
  assert.equal(NSParser.parseExplicit(b+'?pwd=1234')?.folderPath,token+'/'+childToken);
  assert.equal(NSParser.parseLink(a).url,a);
  assert.deepEqual(NSParser.extractLinks(a+'\u200b干扰\n'+b+'?pwd=1234').map(p=>[p.url,p.pwd]),[[a,''],[b,'1234']]);
  assert.notEqual(resourceKey(a),resourceKey(b));assert.notEqual(resourceKey(a),resourceKey(rootUrl));
  assert.equal(NSParser.parseExplicit('https://other.test/s/share/'+token+'?x='+a),null);
  assert.equal(NSParser.parseExplicit('https://pan.baidu.com/s/1example/other'),null);
});

// 模拟的仅是官网边界；真实网页命令负责定位、读取清单、选择按钮和验证结果。
function site({deep=false,guest=false,wrongTrail=false,wrongRoute=false,more=false,wrongCache=false,badReceipt=false}={}){
  const calls=[],writes=[],owner={userId:guest?'':'test-account'};
  async function open(parsed,work){
    const view=parsed?.folderPath||'',nested=deep&&view.includes('/');
    const inFolder=!!parsed&&(!deep||!!view),path=parsed?rootUrl+(inFolder?'/'+(view||token):''):'https://mypikpak.com/drive/all';
    const roots=deep?[top,folder('other-top','其他顶层目录')]:[top];
    const dirs=nested?[top,sub]:inFolder?[top]:[],tip=dirs.at(-1);
    const visible=tip?(deep&&!nested?[sub,neighbour]:files(tip.id)):roots;
    const detail=Object.fromEntries(dirs.map(d=>[d.id,listing(d.id===top.id&&deep?[sub,neighbour]:files(d.id))]));
    const share={data:{...listing(roots),file_num:String(roots.length)},curDirFiles:visible,dirs:wrongTrail?[]:dirs,detail,selectedIds:[],restoreCache:{},restoreResult:{status:'UNKNOWN'},
      setSelectedIds(ids){this.selectedIds=[...ids];},async setShareDetail({parent_id}){this.detail[parent_id]||=listing(files(parent_id));return {error:null};}};
    if(more)share.data.next_page_token='next';
    const saved=deep?sub:top,drive={getFolderCrumbsFromServer:async()=>[{id:'cloud-dir',name:'官网目录'},{id:'copy',name:saved.name}],
      getFileById:id=>id==='cloud-dir'?{parent_id:''}:{kind:'drive#folder',parent_id:'cloud-dir'}};
    const stores=new Map([['userInfo',owner],['share',share],['file',drive]]);
    const button={get textContent(){return share.selectedIds.length?'保存所选文件到我的 PikPak':'保存全部文件到我的 PikPak';},
      isConnected:true,getAttribute:()=>null,getClientRects:()=>[{}],click(){
        const selected=[...share.selectedIds];writes.push({view,selected});
        const effective=selected.length?visible.filter(f=>selected.includes(f.id)):roots; // 原生保存全部指整个分享，而非当前列表。
        if(effective.length!==1||effective[0].id!==saved.id){share.restoreResult={status:'FAILED'};return;}
        share.restoreCache={savedIds:badReceipt?saved.id:wrongCache?['unrelated']:selected.length?selected:visible.map(f=>f.id)};
        share.restoreResult={status:'SUCCEED',parentId:'cloud-dir',fileIds:['copy']};
      }};
    const url=new URL(path);
    const ctx={document:{getElementById:()=>({__vue_app__:{config:{globalProperties:{$pinia:{_s:stores},$route:{path:wrongRoute?'/s/share/elsewhere':url.pathname}}}}}),querySelectorAll:()=>[button]},
      location:url,crypto,TextEncoder,setTimeout,URL,getComputedStyle:()=>({display:'block',visibility:'visible'}),performance:{getEntriesByType:()=>[]}};
    const command=vm.runInNewContext('('+pikpakPageCommand.toString()+')',ctx);
    const call=async(op,args={})=>{calls.push([view,op]);const reply=await command({...args,op,shareId:parsed?'share':'',folderPath:view,deadline:Date.now()+1200});
      if(!reply?.ok)throw Object.assign(Error(reply?.code),{reason:reply?.code});return reply;};
    return work(call,await call('session'));
  }
  return {open,provider:createPikpakDefaultProvider(open),calls,writes};
}
test('官网自动进入唯一文件夹：显式目录和旧根链接都只整存一次，实际目录可复核',async()=>{
  for(const p of [link,{...link,folderPath:''}]){
    const {provider,writes}=site(),info=await provider.inspectShare(p);
    assert.equal(info.ok,true);assert.equal(info.entries[0].id,top.id);assert.equal(info.size.bytes,'1000');
    const checkpoints=[];
    const r=await provider.saveChunk(p,{entryIds:[top.id],inspectionKey:info.inspectionKey},async item=>checkpoints.push(item));
    assert.equal(r.status,'confirmed');assert.deepEqual(writes,[{view:'',selected:[]}]);
    assert.equal(r.receipt.destination.path,'/官网目录');assert.equal(checkpoints.length,2);
    assert.equal((await provider.confirmChunk(p,r.receipt)).status,'confirmed');assert.equal(writes.length,1);
  }
});
test('深层链接只在父目录选中指定文件夹，不勾选兄弟、不保存全分享',async()=>{
  const {provider,writes}=site({deep:true}),p={...link,folderPath:token+'/'+childToken};
  const info=await provider.inspectShare(p);assert.equal(info.ok,true);
  assert.deepEqual(info.entries.map(f=>f.id),[sub.id]);assert.equal(info.size.bytes,'1000');
  const r=await provider.saveChunk(p,{entryIds:[sub.id],inspectionKey:info.inspectionKey});
  assert.equal(r.status,'confirmed');assert.deepEqual(writes,[{view:token,selected:[sub.id]}]);
  assert.notEqual((await provider.confirmChunk(link,r.receipt)).status,'confirmed','兄弟或上级链接不能冒用回执');
});
test('目录身份不符或根列表未读完都不点保存；一次提交后的错回执仍待核对',async()=>{
  for(const mode of [{wrongTrail:true},{more:true}]){
    const {open,writes}=site(mode);
    await assert.rejects(()=>open({...link,folderPath:''},(call,s)=>call('prepare',{owner:s.key,ids:[top.id]})));
    assert.equal(writes.length,0);
  }
  const {provider,writes}=site({wrongCache:true}),r=await provider.saveOne(link,'/组目录');
  assert.equal(r.pending,true);assert.equal(r.retrySafe,false);assert.equal(writes.length,1);
});
test('后台打开精确的子目录，若被改为同一分享下的另一目录也不能继续执行',async()=>{
  const opened=[],removed=[];let injected=0;
  const browser={tabs:{get:async()=>({url:rootUrl+'/sibling',active:false}),remove:async id=>removed.push(id)},
    scripting:{executeScript:async()=>{injected++;return [{result:{ok:true,loggedIn:true}}];}}};
  const open=createPikpakBridge(browser,async t=>{opened.push(t.url);return {id:3};},{readyMs:100});
  await assert.rejects(()=>open(link,()=>{throw Error('不应到达操作');}),/网页|页面/);
  assert.deepEqual(opened,[rootUrl+'/'+token]);assert.equal(injected,0);assert.deepEqual(removed,[]);
});
test('网页路由正在切换或未报告当前目录时不放大到根；异常回执不能报成功',async()=>{
  const owner='a'.repeat(64),ops=[];
  const provider=createPikpakDefaultProvider(async(_p,work)=>work(async op=>{
    ops.push(op);return op==='scope'?{}:{items:[{id:'outsider',name:'根项目',kind:'file',bytes:'5'}],nextCursor:'',count:1};
  },{loggedIn:true,key:owner}));
  await assert.rejects(()=>provider.inspectShare(link),/目录/);assert.deepEqual(ops,['scope']);
  const mismatch=site({wrongRoute:true});await assert.rejects(()=>mismatch.provider.inspectShare(link));assert.equal(mismatch.writes.length,0);
  const bad=site({badReceipt:true});assert.equal((await bad.provider.saveOne(link,'')).pending,true);assert.equal(bad.writes.length,1);
});
