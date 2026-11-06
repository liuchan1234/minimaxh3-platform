// Costume categories for the character look studio. Built-ins live in code;
// user-defined ones persist in DATA_DIR/look-categories.json. The category is
// only a hint for the LLM prompt writer — it never becomes a look on its own.
import crypto from 'node:crypto';

const FILE = 'look-categories.json';
const VERSION = 1;
const MAX_CUSTOM = 50;
const LABEL_MAX = 20;
const HINT_MAX = 200;

const bad = (status, message) => Object.assign(new Error(message), { status });

/** Category name, trimmed and length-limited; never treated as a look label. */
export function normalizeCategoryLabel(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, LABEL_MAX)
    .trim();
}

function normalizeHint(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, HINT_MAX);
}

export const BUILTIN_LOOK_CATEGORIES = [
  {
    id: 'xianxia',
    label: '仙子',
    hint: '仙侠仙气，轻纱飘带，云纹刺绣，月白/烟粉/浅青，发冠或流苏发饰，轻灵出尘'
  },
  {
    id: 'gufeng',
    label: '古风',
    hint: '汉服襦裙/圆领袍/官服，宽袖束腰，玉佩香囊，发髻簪钗，织锦与暗纹'
  },
  {
    id: 'modern',
    label: '现代都市',
    hint: '都市通勤或休闲时装，衬衫/风衣/针织，简约配饰，干净利落的现代发型'
  },
  {
    id: 'republican',
    label: '民国',
    hint: '旗袍/中山装/学生装，盘扣、立领、呢料，复古手包与发油，民国旧上海气质'
  },
  {
    id: 'campus',
    label: '校园',
    hint: '校服或青春休闲装，针织开衫/百褶裙/运动外套，书包与简单发饰，清爽学生气'
  },
  {
    id: 'workplace',
    label: '职场',
    hint: '西装套装/职业裙装，利落剪裁，腕表与公文包，干练成熟的妆容与发型'
  },
  {
    id: 'wuxia',
    label: '武侠',
    hint: '劲装/披风/斗笠，皮革与粗布，束发或高马尾，佩剑与护腕，江湖侠气'
  },
  {
    id: 'cyberpunk',
    label: '赛博朋克',
    hint: '机能风外套/紧身内搭，霓虹配色，金属扣件与发光配饰，利落短发或编发'
  },
  {
    id: 'formal',
    label: '礼服',
    hint: '晚礼服/婚纱/红毯造型，礼服剪裁与光泽面料，珠宝首饰，精致盘发或披发'
  },
  {
    id: 'fantasy',
    label: '奇幻',
    hint: '精灵/法师/骑士风格，斗篷、皮革护甲或长袍，刺绣与魔法感配饰，异世界气质'
  }
];

function normalizeCustom(value) {
  if (!value || typeof value !== 'object') return null;
  const id = String(value.id ?? '').trim();
  const label = normalizeCategoryLabel(value.label);
  if (!id.startsWith('cat-') || !label) return null;
  return {
    id,
    label,
    hint: normalizeHint(value.hint),
    createdAt: Number(value.createdAt) || 0
  };
}

export class LookCategories {
  constructor({ store }) {
    this.store = store;
    this.custom = [];
  }

  async init() {
    const data = await this.store.readJson(FILE, { version: VERSION, custom: [] });
    const seenLabels = new Set(BUILTIN_LOOK_CATEGORIES.map((item) => item.label.toLowerCase()));
    const seenIds = new Set();
    this.custom = [];
    for (const raw of Array.isArray(data?.custom) ? data.custom : []) {
      const item = normalizeCustom(raw);
      if (!item) continue;
      const key = item.label.toLowerCase();
      if (seenLabels.has(key) || seenIds.has(item.id)) continue;
      seenLabels.add(key);
      seenIds.add(item.id);
      this.custom.push(item);
    }
    if (this.custom.length > MAX_CUSTOM) this.custom = this.custom.slice(0, MAX_CUSTOM);
  }

  list() {
    return [
      ...BUILTIN_LOOK_CATEGORIES.map((item) => ({ ...item, custom: false })),
      ...this.custom.map((item) => ({ ...item, custom: true }))
    ];
  }

  /** Look up by stable id or by (case-insensitive) human label. */
  get(idOrLabel) {
    const wanted = String(idOrLabel ?? '').trim();
    if (!wanted) return null;
    const byId = this.list().find((item) => item.id === wanted);
    if (byId) return byId;
    const label = normalizeCategoryLabel(wanted).toLowerCase();
    return this.list().find((item) => item.label.toLowerCase() === label) ?? null;
  }

  persist() {
    return this.store.writeJson(FILE, {
      version: VERSION,
      custom: this.custom
    });
  }

  async add({ label, hint = '' } = {}) {
    const clean = normalizeCategoryLabel(label);
    if (!clean) throw bad(400, '分类名称不能为空');
    if (this.get(clean)) throw bad(409, `分类「${clean}」已存在`);
    if (this.custom.length >= MAX_CUSTOM) throw bad(409, `自定义分类最多 ${MAX_CUSTOM} 个`);
    const item = {
      id: `cat-${crypto.randomUUID()}`,
      label: clean,
      hint: normalizeHint(hint),
      createdAt: Date.now()
    };
    this.custom.push(item);
    await this.persist();
    return { ...item, custom: true };
  }

  async remove(id) {
    const wanted = String(id ?? '').trim();
    const item = this.custom.find((entry) => entry.id === wanted);
    if (!item) {
      if (BUILTIN_LOOK_CATEGORIES.some((entry) => entry.id === wanted)) {
        throw bad(400, '内置分类不能删除');
      }
      throw bad(404, '分类不存在');
    }
    this.custom = this.custom.filter((entry) => entry.id !== wanted);
    await this.persist();
    return item;
  }
}
