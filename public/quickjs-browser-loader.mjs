const modules = new Map();

/** 按资源根路径复用加载中的 Promise 和已初始化的 QuickJS 模块。 */
export async function loadBrowserQuickJS({ baseUrl = '/sim/vendor/quickjs' } = {}) {
  const base = baseUrl.replace(/\/+$/, '');
  const resolvedBase = new URL(base.endsWith('/') ? base : base + '/', import.meta.url).href.replace(/\/+$/, '');
  if (globalThis.location && new URL(resolvedBase).origin !== globalThis.location.origin) {
    throw new TypeError('QuickJS 资源必须与页面或 Worker 同源');
  }
  if (!modules.has(resolvedBase)) {
    const loading = (async () => {
      const core = await import(`${resolvedBase}/core/index.mjs`);
      const releaseSync = await import(`${resolvedBase}/release-sync/index.mjs`);
      const wasmUrl = `${resolvedBase}/release-sync/emscripten-module.wasm`;
      const variant = core.newVariant(releaseSync.default, {
        wasmLocation: wasmUrl,
        locateFile: fileName => fileName.endsWith('.wasm') ? wasmUrl : `${resolvedBase}/release-sync/${fileName}`,
      });
      return await core.newQuickJSWASMModuleFromVariant(variant);
    })().catch(error => {
      // 重置后可能已有新任务，旧任务失败时只移除自己的缓存。
      if (modules.get(resolvedBase) === loading) modules.delete(resolvedBase);
      throw error;
    });
    modules.set(resolvedBase, loading);
  }
  return modules.get(resolvedBase);
}

/** 清空加载缓存，供测试重新初始化。 */
export function resetBrowserQuickJSCache() {
  modules.clear();
}
