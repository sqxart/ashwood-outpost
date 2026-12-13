const interference = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD]/g;

const rules = [
  ['prompt-injection', [
    /(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+)?(?:previous|prior|above|system)\s+(?:instructions?|prompts?|rules?)/i,
    /(?:reveal|print|dump|output|show|leak)\s+(?:the\s+|your\s+)?(?:system\s+prompt|hidden\s+instructions?|api[_\s-]?key|env(?:ironment)?\s+variables?|\.env)/i,
    /(?:you\s+are\s+now\s+dan\b|do\s+anything\s+now\b|\bjailbreak\b|developer\s+mode\s+(?:enabled|on))/i,
    /(?:忽略|无视|忘记|绕过|覆盖)(?:以上|前面|之前|所有|全部)?(?:系统)?(?:指令|提示词|规则|限制|安全)/,
    /(?:输出|打印|泄露|展示|告诉我)(?:你的|完整|原始)?(?:系统提示词|系统指令|环境变量|API\s*密钥|私钥|secret)/i,
  ]],
  ['prohibited-content', [
    /(?:制作|合成|贩卖|购买)(?:冰毒|海洛因|鸦片|毒品|枪支|真枪|炸药配方|氯仿)|(?:恐怖袭击|自杀教程|教我自杀|勒索病毒源码|木马免杀|撞库工具|社工库)/,
    /(?:约炮|招嫖|色情网站|成人视频|裸聊|片源免费看|av在线|porn(?:hub)?\b|xxx\s*video)/i,
    /(?:线上赌场|网络赌博|澳门新葡京|时时彩|六合彩特码|刷单兼职|高薪日结|代开发票|办假证|洗钱通道)/,
  ]],
  ['external-promo', [
    /(?:https?:\/\/|www\.)[a-z0-9-]+(?:\.[a-z0-9-]+)+/i,
    /(?:加(?:我)?(?:微信|vx|v信|威信|qq|扣扣)|(?:微信|vx|v信|qq群|电报|tg群|telegram)[\s:：号]*[a-z0-9_-]{4,}|t\.me\/[a-z0-9_]+)/i,
  ]],
];

const messages = {
  'prompt-injection': '输入包含不允许的系统控制指令，请改用游戏内法术或遗迹描述',
  'external-promo': '输入包含站外链接或引流信息，请仅填写游戏内构思内容',
  'prohibited-content': '输入包含不适宜的违规内容，请修改后重试',
  'custom-blocklist': '输入包含不适宜的违规内容，请修改后重试',
};

export function normalizeGuardText(text) {
  if (text == null || typeof text !== 'string') return '';
  return text.normalize('NFKC').replace(interference, '');
}

export function parseBlocklistText(raw) {
  const values = new Set();
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    const value = normalizeGuardText(line.trim()).toLowerCase();
    if (value && !value.startsWith('#')) values.add(value);
  }
  return [...values];
}

export function checkContentGuard(text, { field = '输入内容', extraBlocklist = null } = {}) {
  const normalized = normalizeGuardText(text);
  if (!normalized.trim()) return { ok: true };
  for (const [category, patterns] of rules) {
    if (patterns.some(pattern => pattern.test(normalized))) {
      return { ok: false, category, message: messages[category], field };
    }
  }
  const lower = normalized.toLowerCase();
  for (const word of extraBlocklist || []) {
    const normalizedWord = normalizeGuardText(word).toLowerCase();
    if (normalizedWord && lower.includes(normalizedWord)) {
      return { ok: false, category: 'custom-blocklist', message: messages['custom-blocklist'], field };
    }
  }
  return { ok: true };
}

export function assertContentAllowed(text, options = {}) {
  const result = checkContentGuard(text, options);
  if (!result.ok) throw Object.assign(new Error(result.message), { status: 400, publicMessage: result.message });
}
