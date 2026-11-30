// 标题拖动只改变纵向停靠比例；同一比例在不同窗口大小、面板高度下均不会越界。
(function (global) {
  'use strict';

  function bind(host, handles, onCommit) {
    const margin = 10; // 对应面板的视口最大高度，顶底各留 10 像素。
    let saved = 0.5; // 最近保存的位置，未设置时居中。
    let drag = null; // 仅记录当前主指针、抓取偏移及预览比例。
    const targets = Array.isArray(handles) ? handles : [handles]; // 标题与图标共享一个停靠比例。

    // 以视口百分比减去面板自身同等百分比，不用监听页面滚动或尺寸变化。
    function place(ratio) {
      host.style.top = 'calc(' + (ratio * 100) + '% + ' + (margin * (1 - 2 * ratio)) + 'px)';
      host.style.transform = 'translateY(' + (-ratio * 100) + '%)';
    }
    // 外部位置更新不打断正在进行的拖动；取消时回到最新保存值。
    function setRatio(value) {
      saved = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0.5;
      if (!drag) place(saved);
    }
    // 松手表示提交，其余中断（如域名被移除）仅撤销本次拖动。
    function finish(commit = false) {
      if (!drag) return;
      const { id, ratio, moved, handle } = drag;
      drag = null;
      if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id);
      handle.classList.remove('ns-dragging');
      if (commit && moved) { saved = ratio; onCommit(ratio); }
      place(saved);
    }
    for (const header of targets) {
      let suppressClick = false; // 拖动后仅吞掉本次鼠标 click，键盘激活不受影响。
      header.addEventListener('click', event => {
        if (suppressClick && event.detail) { event.preventDefault(); event.stopImmediatePropagation(); }
        suppressClick = false;
      }, true);
      header.addEventListener('pointerdown', event => {
        if (drag || !event.isPrimary || event.button !== 0 || (header.id !== 'ns-launcher' && event.target.closest('button, a, input, select, textarea'))) return;
        suppressClick = false;
        if (header.id !== 'ns-launcher') event.preventDefault();
        drag = { id: event.pointerId, handle: header, startY: event.clientY, offset: event.clientY - host.getBoundingClientRect().top, ratio: saved, moved: false };
        header.setPointerCapture(event.pointerId);
        header.classList.add('ns-dragging');
      });
      header.addEventListener('pointermove', event => {
        if (drag?.id !== event.pointerId) return;
        if (!drag.moved && Math.abs(event.clientY - drag.startY) < 4) return;
        const travel = window.innerHeight - host.getBoundingClientRect().height - 2 * margin; // 实际可移动的距离。
        if (travel <= 0) return;
        drag.ratio = Math.max(0, Math.min(1, (event.clientY - drag.offset - margin) / travel));
        drag.moved = true;
        place(drag.ratio);
      });
      header.addEventListener('pointerup', event => {
        if (drag?.id === event.pointerId) { suppressClick = drag.moved; finish(true); }
      });
      for (const type of ['pointercancel', 'lostpointercapture']) {
        header.addEventListener(type, event => { if (drag?.id === event.pointerId) finish(); });
      }
    }
    return { setRatio, cancel: () => finish() };
  }

  global.NSPanelPosition = { bind };
})(globalThis);
