import { labels, saveVerificationLabels } from './display.js';

// 对历史转存逐条授权；浮窗打开时在浮窗自身显示，取消、Esc 或关闭窗口都不发请求。
export function chooseManualLinks(doc, choices) {
  const option = c => ({id:c.id,token:c.token});
  if (!choices.some(c => c.confirm)) return Promise.resolve(choices.map(option));
  const el = (tag,text,css) => { const n=doc.createElement(tag); if (text) n.textContent=text; if (css) n.className=css; return n; };
  const dialog=el('dialog',null,'manual-save-dialog'), rows=[], submit=el('button','保存所选链接','manual-save-submit');
  dialog.setAttribute('aria-label','手动保存到网盘');
  dialog.append(el('h2','手动保存到网盘'),el('p','勾选你已核对、仍要保存的分享。已有记录的分享会整条重新转存，可能产生同名副本；未勾选的不动。'));
  const list=el('div',null,'manual-save-choices');
  for (const c of choices) {
    const line=el('div'), label=el('label'), check=el('input'), detail=el('span');
    check.type='checkbox'; check.checked=c.mode==='cloud' && (!c.confirm || choices.length===1 || ['not_found','partial'].includes(c.verification));
    const state=c.mode==='cloud' ? labels[c.status] || '云端链接' : (c.mode==='local' ? '仅本地' : '原为跳过')+' · 选中后改为云端';
    detail.append(el('strong',c.name || c.url),el('small',state+(c.verification ? ' · '+(saveVerificationLabels[c.verification] || '') : '')),
      el('small',c.url),el('small','目标：'+c.path)); label.append(check,detail); line.append(label);
    let password;
    if (c.passwords.length) {
      password=el('select'); password.setAttribute('aria-label','选择已核对的提取码');
      password.append(el('option','请选择已核对的提取码')); password.options[0].value='';
      for (const value of c.passwords) { const item=el('option',value); item.value=value; password.append(item); }
      line.append(password);
    }
    rows.push({c,check,password}); list.append(line);
  }
  const cancel=el('button','取消','manual-save-cancel'), actions=el('div',null,'manual-save-actions'); actions.append(cancel,submit); dialog.append(list,actions);
  const selected=() => rows.filter(r=>r.check.checked);
  const sync=() => { const checked=selected(); submit.disabled=!checked.length || checked.some(r=>r.password && !r.password.value); };
  dialog.addEventListener('change',sync); sync();
  return new Promise(resolve=>{
    const finish=value=>{ doc.defaultView.removeEventListener('pagehide',leave); dialog.remove(); resolve(value); };
    const leave=()=>finish(null);
    cancel.onclick=leave; dialog.addEventListener('cancel',e=>{e.preventDefault();leave();});
    submit.onclick=()=>finish(selected().map(({c,password})=>({...option(c),...(password && {password:password.value})})));
    doc.defaultView.addEventListener('pagehide',leave,{once:true}); doc.body.append(dialog); dialog.showModal(); cancel.focus();
  });
}
