// 兼容 Chrome 101 的请求超时：同时覆盖响应体读取，不重放任何写请求。
export async function fetchJson(url, options = {}, timeoutMs = 15000, bodyType = 'json') {
  const controller = new AbortController(); // 仅中止本次请求。
  const abort = () => controller.abort(); // 传播调用方取消信号。
  const timer = setTimeout(abort, timeoutMs); // 有界占用平台串行器。
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    let data; // 非 JSON 响应保留 HTTP 状态交给平台解释。
    try { data = bodyType === 'text' ? await response.text() : await response.json(); } catch (error) {
      if (controller.signal.aborted) throw error;
      data = null;
    }
    return { response, data };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
  }
}
