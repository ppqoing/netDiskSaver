import {resourceConfig} from '../workbench/resource-config.js';

// 配置只在用户选择导入/导出时读写；不会替用户授权或接触本地记录文件。
const byId = id => document.getElementById(id);
const result = byId('config-result'), file = byId('config-file');
// 内嵌时请工作台显示已有的编辑分区；单独打开、另开标签时保留正常链接行为。
byId('open-name-library').addEventListener('click', event => {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
  if (window.frameElement?.dispatchEvent(new Event('workbench:open-names', {cancelable:true})) === false) event.preventDefault();
});
async function refreshCount() { byId('name-count').textContent = '已记住 '+(await resourceConfig.names()).length+' 个资源名'; }
chrome.storage.onChanged.addListener((changes,area)=>{ if(area==='local' && changes.resourceNames) {resourceConfig.invalidate(); refreshCount();} });
byId('config-export').onclick = async()=>{
  try { const data=await resourceConfig.exportConfig(), url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));
    const link=document.createElement('a'); link.href=url; link.download='网盘快存-插件配置.json'; link.click();
    setTimeout(()=>URL.revokeObjectURL(url),10000); result.textContent='已导出 '+data.resourceNames.length+' 个资源名及快存偏好。';
  } catch(error) { result.textContent='导出失败：'+error.message; }
};
byId('config-import').onclick = ()=>file.click();
file.onchange = async()=>{
  try { const selected=file.files[0]; if(!selected)return;
    if(selected.size>8*1024*1024)throw new Error('配置文件超过 8 MB');
    const count=await resourceConfig.importConfig(JSON.parse((await selected.text()).replace(/^\uFEFF/,'')));
    result.textContent='配置已导入，合并后共 '+count+' 个资源名。'; window.dispatchEvent(new Event('resource-config-imported')); await refreshCount();
  } catch(error) { result.textContent='未更改配置：'+error.message; }
  finally { file.value=''; }
};
refreshCount();
