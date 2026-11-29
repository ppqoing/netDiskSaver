import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

// 只读用户自备的录制文件，不重放请求；失败信息不包含个人请求体、标识或文件名。
const capture=process.env.PIKPAK_CAPTURE;
test('真实录制：默认目录提交、同一任务完成和来源到副本的映射相互吻合',{skip:!capture},async()=>{
  const {log}=JSON.parse(await readFile(capture,'utf8'));
  const official=log.entries.filter(e=>/^https:\/\/api-drive\.mypikpak\.(?:com|net)$/.test(new URL(e.request.url).origin));
  const restore=official.filter(e=>e.request.method==='POST'&&new URL(e.request.url).pathname==='/drive/v1/share/restore');
  assert.equal(restore.length,1);
  const item=restore[0],body=JSON.parse(item.request.postData.text);
  // 仅解析两条业务响应；不读取请求头、Cookie 或用户信息。
  const response=e=>JSON.parse(e.response.content.encoding==='base64'?Buffer.from(e.response.content.text,'base64').toString():e.response.content.text);
  const accepted=response(item);
  assert.ok(item.response.status===200&&accepted.restore_status==='RESTORE_START'&&accepted.share_status==='OK');
  assert.ok(!Object.hasOwn(body,'parent_id')&&!Object.hasOwn(body,'to_parent_id')&&!!accepted.file_id&&!!accepted.restore_task_id);
  const finished=official.filter(e=>e.request.method==='GET'&&e.response.status===200&&new URL(e.request.url).pathname==='/drive/v1/tasks/'+accepted.restore_task_id)
    .map(response).find(r=>r.phase==='PHASE_TYPE_COMPLETE'&&Number(r.progress)===100);
  assert.ok(finished?.type==='restore'&&finished.id===accepted.restore_task_id&&finished.params?.share_id===body.share_id);
  const copies=JSON.parse(finished.params.trace_file_ids),sources=body.params.trace_file_ids.split(',');
  assert.ok(sources.length>0&&sources.every(id=>Object.hasOwn(copies,id)&&typeof copies[id]==='string'&&copies[id]&&copies[id]!==id&&copies[id]!==accepted.file_id));
  if(process.env.PIKPAK_EXPECTED_BYTES)assert.equal(String(finished.params.total_size),process.env.PIKPAK_EXPECTED_BYTES);
});
