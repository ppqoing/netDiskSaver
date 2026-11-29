// 测试只替代底层存储，不替代正式状态变更和并发控制。
export function memoryBackend() {
  const stores = new Map(); // 模拟不同对象仓库的独立键空间。
  const table = (name) => { if (!stores.has(name)) stores.set(name, new Map()); return stores.get(name); };
  return {
    async get(name, key) { return structuredClone(table(name).get(key)); },
    async put(name, key, value) { table(name).set(key, structuredClone(value)); },
    async all(name) { return [...table(name).values()].map((value) => structuredClone(value)); },
    async remove(name, key) { table(name).delete(key); },
  };
}
