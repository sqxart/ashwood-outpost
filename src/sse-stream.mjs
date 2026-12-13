/** 每个会话只向一个响应推帧；已让位的响应单独保留到写完或超时。 */
export function createStreamRegistry({drainTimeoutMs = 1500} = {}) {
  const streamClients = new Map();
  const drainingStreams = new Set();

  /** 幂等释放压缩流与响应。正常写完的响应由 HTTP 层收尾。 */
  function disposeStreamEntry(entry) {
    if (entry.disposed) return;
    entry.disposed = true;
    clearTimeout(entry.drainTimer);
    drainingStreams.delete(entry);
    const {sink, res} = entry;
    if (sink && sink !== res && !sink.destroyed) sink.destroy();
    if (res && !res.destroyed && !res.writableFinished) res.destroy();
  }

  /** 让位时给最后一个事件有界写出时间；主动关闭可打断正在进行的收尾。 */
  function closeStreamEntry(key, entry, replaced = false) {
    if (!entry || entry.disposed) return;
    entry.closed = true;
    if (streamClients.get(key) === entry) streamClients.delete(key);
    const {res, sink} = entry;
    if (!replaced || !res || res.destroyed || !sink || sink.destroyed ||
        sink.writableNeedDrain || res.writableNeedDrain) {
      disposeStreamEntry(entry);
      return;
    }
    if (drainingStreams.has(entry)) return;
    drainingStreams.add(entry);
    entry.drainTimer = setTimeout(() => disposeStreamEntry(entry), drainTimeoutMs);
    entry.drainTimer.unref();
    try {
      sink.end('event: superseded\ndata: {}\n\n');
    } catch {
      disposeStreamEntry(entry);
    }
  }

  /** 在开始写入前绑定清理监听；gzip 写端结束后仍要等响应真正写完。 */
  function open(key, entry) {
    closeStreamEntry(key, streamClients.get(key), true);
    streamClients.set(key, entry);
    const close = () => closeStreamEntry(key, entry);
    entry.res.once('error', close);
    entry.res.once('finish', close);
    entry.res.once('close', close);
    if (entry.sink !== entry.res) {
      entry.sink.once('error', close);
      entry.sink.once('close', () => {
        if (!entry.sink.readableEnded) close();
      });
    }
  }

  /** 停服时同时回收活跃流与已经停止推帧的旧响应。 */
  function stop() {
    for (const [key, entry] of streamClients) closeStreamEntry(key, entry);
    for (const entry of drainingStreams) disposeStreamEntry(entry);
  }

  return {streamClients, drainingStreams, open, closeStreamEntry, stop};
}
