import {fetchJson} from '../lib/network-request.js';

const origins = {xunlei:'https://api-pan.xunlei.com',pikpak:'https://api-drive.mypikpak.com'}; // 只访问官方地址，不向任意手填地址发送口令。
const hints = {missing_code:'缺提取码：请补填后重新校验',incorrect_code:'提取码错误，请核对后重新校验',unavailable:'分享已取消、过期或不存在',login_required:'需登录后校验',unconfirmed:'暂时无法确认链接状态'};
const failure = (status,message) => ({ok:false,status,message:message || hints[status]});

// 只按平台明确的证据标缺码；模棱两可的返回以及风控不能算链接失效。
export function availabilityIssue(value,pwd) {
  const text = String(value || '');
  if (/失效或|为空或|或提取码/.test(text)) return failure('unconfirmed',text);
  if (/(?:pass_?code_(?:empty|required|error|invalid)|(?:需要|请输入|缺少|未填|缺)[^；，。]{0,6}(?:提取码|访问码|分享密码|口令)|(?:提取码|访问码|分享密码|口令).{0,4}(?:错误|有误|为空|不正确|必填)|password (?:required|incorrect))/i.test(text)) return failure(pwd ? 'incorrect_code':'missing_code');
  if (/需.*登录|请.*登录|未登录|登录已过期|unauthenticated|unauthorized|login_required|(?:access_?token|session)[_ ]expired|HTTP 401/i.test(text)) return failure('login_required');
  if (/(?:^|\s|SHARE_)(?:EXPIRED|DELETED|CANCELED|CANCELLED)(?:\s|$)|share_not_found|(?:链接|分享|资源)(?:已[被经]?)?(?:失效|取消|过期|不存在)/i.test(text)) return failure('unavailable',hints.unavailable);
  return failure('unconfirmed',text || hints.unconfirmed);
}

// 正常公开分享的元数据可用于校验，不传 Cookie、设备标识、会话令牌或验证码，也不请求下载地址。
export async function inspectPublicShare(parsed,{signal} = {}) {
  const origin = origins[parsed.platform];
  if (!origin || !/^[\w-]+$/.test(parsed.shareId || '')) return failure('unconfirmed','分享地址无效');
  const query = new URLSearchParams({share_id:parsed.shareId,pass_code:parsed.pwd || '',limit:'100'});
  try {
    const {response,data} = await fetchJson(origin+'/drive/v1/share?'+query,{credentials:'omit',redirect:'error',signal});
    const code = String(data?.share_status || ''), err = data?.error || data?.error_code;
    if (!response.ok || err || code && !['OK','NORMAL'].includes(code)) {
      const reason = [code,typeof err === 'string' ? err : '',data?.share_status_text,data?.error_description,data?.message,'HTTP '+response.status].filter(Boolean).join(' ');
      return availabilityIssue(reason,parsed.pwd);
    }
    const files = Array.isArray(data?.files) ? data.files : [];
    const count = data?.file_num ?? data?.file_count ?? data?.total_count ?? (files.length || null);
    const title = data?.share_title || data?.title || data?.file_info?.name || files[0]?.name || '';
    if (count != null && Number(count) === 0 && !files.length) return failure('unconfirmed','分享中没有可核对的文件');
    if (!(Number(count)>0 || ['OK','NORMAL'].includes(code) && title || files.some(f=>f?.id && f.name))) return failure('unconfirmed','未获得分享清单，不能确认可用');
    let bytes = data.total_size ?? data.file_size;
    // 迅雷完整平铺清单可直接按文件字节相加；分页、重复 ID 或子目录一律不冒充总大小。
    if(bytes==null && parsed.platform==='xunlei' && files.length && Number(count)===files.length && data.next_page_token==='' &&
      new Set(files.map(f=>f?.id)).size===files.length && files.every(f=>typeof f?.id==='string' && f.id && f.kind==='drive#file' &&
        (typeof f.size==='string' && /^\d+$/.test(f.size) || Number.isSafeInteger(f.size) && f.size>=0)))
      bytes=files.reduce((sum,f)=>sum+BigInt(f.size),0n).toString();
    const size = /^(0|[1-9]\d*)$/.test(String(bytes)) && (typeof bytes !== 'number' || Number.isSafeInteger(bytes))
      ? {bytes:String(bytes),status:'complete',unknownCount:0} : {bytes:'0',status:'unknown',unknownCount:1,reason:'平台未提供可核对的总大小'};
    return {ok:true,status:'valid',message:'链接可用',title,count:count == null ? undefined : Number(count),size};
  } catch (error) { return failure('unconfirmed','无法读取官方分享信息：'+error.message); }
}
