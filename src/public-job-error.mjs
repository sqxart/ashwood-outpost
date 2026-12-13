/** 对外仅使用固定文案，上游错误只用于判断类别。 */
export function publicJobError(error) {
  const message = String(error?.message ?? error ?? '');
  if (['已退回初版协议','维护协议生成超时','已取消维护协议生成','服务重启研究中断，退还预留研究点','上次协议生成已中断，继续使用初版哨戒。','协议排队已超时。'].includes(message)) return message;
  if (/超时|timeout|timed out/i.test(message)) return '任务超时，请重试';
  if (/取消|abort|cancel/i.test(message)) return '任务已取消';
  if (/次数已用尽|配额|额度|预算|上限|并发|限流|繁忙|429/.test(message)) return '当前任务额度或并发已达上限，请稍后再试';
  if (/校验|验证|试演|沙箱|validation/i.test(message)) return '生成结果未通过校验';
  return '模型调用或结果解析失败，请重试';
}
