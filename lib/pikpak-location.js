// 只信官网回执里的业务 ID；跳转地址始终由扩展生成，不打开存档里的任意 URL。
export const pikpakId=id=>typeof id==='string' && /^[\w-]{1,256}$/.test(id) && !['__proto__','constructor','prototype'].includes(id);
// 只用合法的分享号和官网目录段拼地址；无效子路径不能降级为整个分享。
export function pikpakSharePath({shareId,folderPath=''}={}){
  if(!pikpakId(shareId)||typeof folderPath!=='string')return '';
  const parts=folderPath?folderPath.split('/'):[];
  return parts.length<=32&&parts.every(pikpakId)?'/s/'+[shareId,...parts].join('/'):'';
}
export function pikpakLocation(row){
  if(row?.platform!=='pikpak'||row.mode!=='cloud')return null;
  const d=row.destination||{},trusted=d.mode==='pikpak-default',file=trusted&&pikpakId(d.fileId),parent=trusted&&pikpakId(d.parentId);
  const url=new URL('https://mypikpak.com/drive/recent'+(parent?'/'+d.parentId:''));
  if(file){url.searchParams.set('action','highlight_files');url.searchParams.set('file_ids',d.fileId);}
  const path=file && typeof d.path==='string' && d.path.startsWith('/')?d.path:'';
  const hint=parent&&typeof d.parentName==='string'&&d.parentName?'文件夹「'+d.parentName+'」':'';
  return {path,url:url.href,label:path?'PikPak 实际位置：'+path:hint?'PikPak 实际位置：'+hint+'（可定位）':
    parent&&file?'PikPak 官网已返回文件位置（可定位，实际目录待核对）':'PikPak 官网默认位置（未取得实际目录，不使用组目录）'};
}
