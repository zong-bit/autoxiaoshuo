// 注册表契约：六类注册表的 Schema 定义与归一化。
// 设计原则（对齐多Agent分工）：每类信息有唯一权威数据结构，下游Agent只读注册表、不重新发明。
// 归一化策略：宽松接收（LLM 输出字段常有出入）+ 严格输出——丢弃非法条目、补齐必填、字符串裁剪。

export const REGISTRY_KINDS = [
  "visualBible",
  "narrativeSkeleton",
  // 参考图归属（图片↔实体绑定表）：见 job/imageBindings.js。放在最前面跑（A1 骨架之后、A2/A0 之前），
  // 产出由场景图/角色图/道具图三条链路优先消费——"用哪张图"由模型看了图之后定，不再靠程序按图名猜。
  "imageBindings",
  "characterRegistry",
  "propRegistry",
  "sceneRegistry",
  "transitionRegistry",
  "soundRegistry",
  "scriptRegistry",
];

function clean(value, max = 400) {
  return String(value ?? "").trim().slice(0, max);
}

function cleanArray(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => clean(item, 200)).filter(Boolean);
}

function idOf(prefix, index) {
  return `${prefix}${String(index + 1).padStart(3, "0")}`;
}

// —— 各注册表归一化 ——

function normalizeVisualBible(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    tone: clean(src.tone, 200),
    // 扩写为"完整视觉设计书"后新增的字段：色彩板 / 时代科技质感 / 角色造型总则 / 各地点氛围
    palette: clean(src.palette, 400),
    lighting: clean(src.lighting, 200),
    materials: clean(src.materials, 200),
    eraTexture: clean(src.eraTexture, 300),
    cameraLanguage: clean(src.cameraLanguage, 300),
    characterStyling: clean(src.characterStyling, 400),
    // 各地点氛围基调：基调要覆盖全片地点，逐地点给差异（下游场景底图按名取用）
    locationMoods: (Array.isArray(src.locationMoods) ? src.locationMoods : [])
      .map((m) => ({ scene: clean(m?.scene, 60), mood: clean(m?.mood, 200) }))
      .filter((m) => m.scene && m.mood),
    // 风格总类（题材锚点，如"赛博朋克"）：生图的正向关键词与负面词都由它派生
    genre: clean(src.genre, 60),
    atmosphereSuffix: clean(src.atmosphereSuffix, 300),
    negativeStyle: clean(src.negativeStyle, 200),
    humanConfirmed: src.humanConfirmed === true,
    updatedAt: clean(src.updatedAt, 40),
  };
}

function normalizeNarrativeSkeleton(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  // 主字段 chapters；兼容历史/LLM 偶发的 beats 命名（读写统一，避免编辑回写丢数据）
  const beats = (Array.isArray(src.chapters) ? src.chapters : Array.isArray(src.beats) ? src.beats : []).filter(
    (b) => b && typeof b === "object" && (clean(b.summary, 600) || clean(b.title, 80)),
  );
  return {
    chapters: beats.map((beat, i) => {
      const b = beat;
      return {
        id: clean(b.id, 20) || idOf("BK", i),
        title: clean(b.title, 80),
        location: clean(b.location, 60),
        characters: cleanArray(b.characters),
        props: cleanArray(b.props),
        mood: clean(b.mood, 100),
        summary: clean(b.summary, 600),
        // 回忆/梦境类节拍必填：insert＝插入式（闪一下，回忆前后同一时刻同一状态）；
        // narrative＝叙事式（回忆期间现实时间在走，回来时状态可能已变、甚至换场）。
        // 回程段能不能沿用回忆前的尾帧，全看这个值——标错会把"坐下的人"拍成还站着。
        memoryMode: ["insert", "narrative"].includes(b.memoryMode) ? b.memoryMode : "",
        // 拍级结构化标记（用户 2026-09-17 定稿：连续运镜要不要合段，从"下游提示词硬压"改成
        // "上游标字段 + 下游读字段执行 + 程序兜底"）。这两个字段**决定下游策略**，所以要归一化：
        //   flow＝这一拍与**上一拍**是否属于同一次不间断的镜头运动：continuous=是 / cut=否（含第一拍）。
        //   kind＝environment（纯环境/空间展示拍，没有可辨识人物与事件）/ narrative（其余）。
        // 非法或缺失一律取**保守默认**（cut / narrative＝与改动前逐字一致的行为）：
        // 老任务数据里没有这两个字段，重跑时不能被"字段缺失"改成合段或跳过位置图。
        flow: b.flow === "continuous" ? "continuous" : "cut",
        kind: b.kind === "environment" ? "environment" : "narrative",
      };
    }),
    humanConfirmed: src.humanConfirmed === true,
    updatedAt: clean(src.updatedAt, 40),
  };
}

// 参考图归属（图片↔实体绑定表）：一条 = "这张图是给谁用的"。
// 宽松接收（模型偶尔给错字段名/多给字段）+ 严格输出：丢掉认不出 imageId/kind/target 的条目
// （宁缺勿错——下游查不到绑定就走兜底，总比拿一条错绑定去配图强）。
// kind 白名单：scene（地点）/ character（角色）/ prop（道具）。
export const IMAGE_BINDING_KINDS = ["scene", "character", "prop"];

function normalizeImageBindings(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const entries = Array.isArray(src.bindings) ? src.bindings : [];
  return {
    bindings: entries
      .map((entry) => {
        const b = entry && typeof entry === "object" ? entry : {};
        const kind = clean(b.kind, 20);
        const confidence = Number(b.confidence);
        return {
          imageId: clean(b.imageId, 64),
          kind: IMAGE_BINDING_KINDS.includes(kind) ? kind : "",
          // 绑定到"清单里逐字存在的名字"（地点取自骨架地点清单、角色取自角色表）
          target: clean(b.target, 60),
          // 名字权威统一：模型认定这张图的图名才是权威名时写在这里，程序据此把骨架/场景卡改名对齐
          canonicalName: clean(b.canonicalName, 60),
          // 版本（角色形象变更多版本定妆图用）：空＝无版本信息的那条
          variant: clean(b.variant, 40),
          confidence: Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0,
          reason: clean(b.reason, 300),
          // 这一条是什么时候定的（返工修正时保留最初那一版的时间，便于人看出"哪几条是老结论"）
          at: clean(b.at, 40),
        };
      })
      .filter((b) => b.imageId && b.kind && b.target),
    // 判定依据指纹（上传图清单 + 骨架地点清单 + 角色表）：一样就不用重跑，见 imageBindings.js
    basisFingerprint: clean(src.basisFingerprint, 400),
    humanConfirmed: src.humanConfirmed === true,
    updatedAt: clean(src.updatedAt, 40),
  };
}

function normalizeCharacterRegistry(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const entries = (Array.isArray(src.characters) ? src.characters : []).filter(
    (c) => c && typeof c === "object" && clean(c.name, 40),
  );
  return {
    characters: entries.map((entry, i) => {
      const c = entry;
      return {
        id: clean(c.id, 20) || idOf("CH", i),
        name: clean(c.name, 40),
        // 别名：本片里指同一个人的其它写法。A2 模型给出，用于把被拆开的同一角色折叠成一条
        // （骨架写「磨刀男人」、分段又写「磨刀人甲」这类），避免各建一条、各出一张参考图
        aliases: cleanArray(c.aliases),
        appearanceAnchor: clean(c.appearanceAnchor, 400),
        wardrobe: clean(c.wardrobe, 300),
        // 年龄/身高独立成字段（此前只有 build 一行字符串"女 / 24 / 160cm"，
        // 前端注册表没法单独显示，下游要拿身高也只能靠解析字符串）
        age: clean(c.age, 20),
        height: clean(c.height, 20),
        build: clean(c.build, 150),
        voiceAssetId: clean(c.voiceAssetId, 40),
        // 声线描述（没有音频资产时用文字绑定声音，如「年轻沙哑女声」）：渲染时逐段注入 H3 提示词，
        // 保证同一角色全片声音一致，而不是每段让模型另编一个声音
        voiceDescription: clean(c.voiceDescription, 200),
        // 无实体角色（只闻其声：神秘声音/电话里的人/广播…）：要注册（台词与声线得挂在角色上），
        // 但**不出参考图、不进位置图**——下游按这个字段跳过生图与站位绑定
        voiceOnly: c.voiceOnly === true,
        referenceImageIds: cleanArray(c.referenceImageIds),
        source: clean(c.source, 20) || "generated",
        humanConfirmed: c.humanConfirmed === true,
      };
    }),
    updatedAt: clean(src.updatedAt, 40),
  };
}

function normalizePropRegistry(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const entries = (Array.isArray(src.props) ? src.props : []).filter(
    (p) => p && typeof p === "object" && clean(p.name, 40),
  );
  return {
    props: entries.map((entry, i) => {
      const p = entry;
      return {
        id: clean(p.id, 20) || idOf("PR", i),
        name: clean(p.name, 40),
        appearanceAnchor: clean(p.appearanceAnchor, 400),
        trajectory: clean(p.trajectory, 300),
        referenceImageIds: cleanArray(p.referenceImageIds),
        // 道具 / 场景固定陈设（用户 2026-09-15 实测定稿：「我看到还在合成场景里面的东西，价目牌？
        // 这他妈是应该合成的吗…废铁架也是」）：固定在场景里、不被人手持的物件（价目牌/废铁架/货架/桌柜）
        // 不是道具，该合成进场景图。A3 判定落盘，job/io.js 的 isSceneDressing 是程序兜底判据，
        // 两者任一命中都按陈设处理（A3 会把陈设移出道具表并回写场景卡）。
        kind: p.kind === "dressing" ? "dressing" : "prop",
        // 陈设归属的场景名（仅 kind=dressing 有意义）：A3 回写场景卡时按它认名定位
        scene: clean(p.scene, 60),
        // 同一实体的状态变体（用户 2026-09-15 实测：「围巾应该是从一个状态变成另外一个断围巾的状态，
        // 但是这两张图压根就看不出来任何关系」）：合并成一条道具、只出一张基准图，状态差异逐条写在这里，
        // 下游（A10/位置图）引用合并后的那一条图，并在文字里写清本段处于哪个状态。
        states: (Array.isArray(p.states) ? p.states : [])
          .map((s) => ({ name: clean(s?.name, 40), desc: clean(s?.desc, 200) }))
          .filter((s) => s.name),
        // 道具分类（用户定稿 2026-09-15：「一次性道具和多次需要锚定的道具，在注册表里面」）：
        // recurring=出现在 ≥2 个不同分段、需要白底单品图做跨段锚定；oneOff=只出现在 1 个分段。
        // 由 A3 设计道具时按跨段频次判定（见 agents/props.js），P2 缺图清单与 A9 优先读它；
        // 老任务数据没有这个字段 → 归一成空串（未分类），下游按运行时的跨段统计兜底（见 job/io.js needsPropImage）
        anchor: p.anchor === "recurring" ? "recurring" : p.anchor === "oneOff" ? "oneOff" : "",
        // 旧口径的"反复出现"布尔（尾帧道具核对/面板还在读）：与上面的分类同源，避免两个字段互相矛盾
        recurring: p.anchor ? p.anchor === "recurring" : p.recurring === true,
        // 交互 / 仅展示分级（用户定稿 2026-09-13）：角色会拿/用/推/触碰的道具＝交互道具，
        // 画面必须严格还原；只是镜头里一晃而过的陈设＝仅展示，放宽——画不出来可以不要它。
        // 默认 true（严格），保持旧数据的行为不变。
        interactive: p.interactive !== false,
        humanConfirmed: p.humanConfirmed === true,
      };
    }),
    updatedAt: clean(src.updatedAt, 40),
  };
}

function normalizeSceneRegistry(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const entries = (Array.isArray(src.scenes) ? src.scenes : []).filter(
    (s) => s && typeof s === "object" && clean(s.name, 60),
  );
  return {
    scenes: entries.map((entry, i) => {
      const s = entry;
      return {
        id: clean(s.id, 20) || idOf("SC", i),
        name: clean(s.name, 60),
        space: clean(s.space, 400),
        lighting: clean(s.lighting, 200),
        palette: clean(s.palette, 200),
        materials: clean(s.materials, 200),
        visualAnchor: clean(s.visualAnchor, 500),
        baseImagePrompt: clean(s.baseImagePrompt, 800),
        baseImageId: clean(s.baseImageId, 40),
        humanConfirmed: s.humanConfirmed === true,
      };
    }),
    updatedAt: clean(src.updatedAt, 40),
  };
}

// 转场手法枚举（10种+硬切），与 usage_instructions.txt 转场小节保持一致
export const TRANSITION_TECHNIQUES = [
  "动作承接", "物件桥梁", "感官延续", "视线引导", "遮挡转场",
  "运动模糊", "光影过渡", "声音先行", "相似构图", "对话牵引", "硬切",
];

// 转场条目的取用：LLM 输出的形状不稳定（偶尔给裸数组，或把数组塞在别的键下），
// 只认 src.transitions 会把整轮设计丢成空数组 → 校验报"缺少全部换场"（实测三次里两次长这样），
// 白白重跑三轮、最后停拍。宁可多认几种形状，也不要白跑一轮（与场记定界的做法一致）。
const TRANSITION_LIST_KEYS = ["transitions", "items", "list", "records", "entries", "transitionList", "result", "data"];

function transitionsOf(raw) {
  if (Array.isArray(raw)) return raw;
  const src = raw && typeof raw === "object" ? raw : {};
  for (const key of TRANSITION_LIST_KEYS) {
    if (Array.isArray(src[key])) return src[key];
  }
  return [];
}

function normalizeTransitionRegistry(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const entries = transitionsOf(raw);
  return {
    transitions: entries.map((entry, i) => {
      const t = entry && typeof entry === "object" ? entry : {};
      const technique = clean(t.technique, 20);
      return {
        id: clean(t.id, 20) || idOf("TR", i),
        // 换场发生的段序号（=进入 toScene 的第一段，0 起），UI 转场卡按它挂到分段卡
        segmentIndex: Number.isFinite(Number(t.segmentIndex)) ? Number(t.segmentIndex) : -1,
        fromScene: clean(t.fromScene, 60),
        toScene: clean(t.toScene, 60),
        // 换场的种类（用户 2026-09-17 定稿，由程序按段的场景边界四字段填，不经 LLM）：
        //   sceneChange     换地点但人物接着演 → 正常换场，可生成过场环境图
        //   hardCut         与上一段无关的硬启动新场景（重新摆位置图，硬切不需要过场图）
        //   inSegmentChange 段内换场景（回忆/想象闪回、出去又回来）→ 硬切，不需要过场图，
        //                   展示按"起点场景图 → 本段场景图 → 切回来的场景图"三张
        kind: ["sceneChange", "hardCut", "inSegmentChange"].includes(clean(t.kind, 20))
          ? clean(t.kind, 20)
          : "sceneChange",
        // 段内换场时"切回来的场景"（回到起点场景就是起点场景名）：展示第三张图用，不经 LLM 设计
        returnScene: clean(t.returnScene, 60),
        // 本段镜头里出现过的场景序列（展示"本段自己的过程"，含回忆闪回）
        spaces: Array.isArray(t.spaces) ? t.spaces.map((name) => clean(name, 60)).filter(Boolean).slice(0, 6) : [],
        technique: TRANSITION_TECHNIQUES.includes(technique) ? technique : "硬切",
        // 硬切必须给理由（禁止无衔接元素的硬切）
        reason: clean(t.reason, 300),
        description: clean(t.description, 500),
        fromImageId: clean(t.fromImageId, 40),
        toImageId: clean(t.toImageId, 40),
        // 过渡环境图（钻栅栏/掀铁栅这类中间空间）：图级复核认为两张场景图接不上时生成，
        // 挂人工确认门拍板后作为转场两侧段的参考图（见 job/transitionBridge.js）
        bridgeImageId: clean(t.bridgeImageId, 40),
        bridgeName: clean(t.bridgeName, 40),
        bridgePrompt: clean(t.bridgePrompt, 400),
        // 图级复核结论：两个场景具体靠什么元素接上 / 接不上的原因
        link: clean(t.link, 300),
        verifyOk: t.verifyOk === true,
        verifyIssues: clean(t.verifyIssues, 400),
        humanConfirmed: t.humanConfirmed === true,
      };
    }),
    updatedAt: clean(src.updatedAt, 40),
  };
}

function normalizeSoundRegistry(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const bindings = Array.isArray(src.bindings) ? src.bindings : [];
  return {
    // 段级声线绑定：segmentIndex + speaker → voiceAssetId + 参考通道号（1 起）
    bindings: bindings.map((b) => {
      const item = b && typeof b === "object" ? b : {};
      return {
        segmentIndex: Number.isFinite(Number(item.segmentIndex)) ? Number(item.segmentIndex) : -1,
        speaker: clean(item.speaker, 40),
        voiceAssetId: clean(item.voiceAssetId, 40),
        channel: Number.isFinite(Number(item.channel)) ? Number(item.channel) : 0,
      };
    }).filter((b) => b.segmentIndex >= 0 && b.speaker),
    // 说话人 → 声线描述（无音频资产时的文字绑定，全片统一注入 H3 提示词）。
    // 段级声景方案（环境声/事件声/情绪音）**已取消**（用户定稿 2026-09-15：声音只需要锚定人物说话音色，
    // 场景音由 H3 视频提示词代替）——故归一化里不再保留该字段。
    voiceDescriptions: Object.fromEntries(
      Object.entries(
        src.voiceDescriptions && typeof src.voiceDescriptions === "object" ? src.voiceDescriptions : {},
      )
        .map(([speaker, desc]) => [clean(speaker, 40), clean(desc, 200)])
        .filter(([speaker, desc]) => speaker && desc),
    ),
    humanConfirmed: src.humanConfirmed === true,
    updatedAt: clean(src.updatedAt, 40),
  };
}

// A5 标准格式剧本：结构化 scenes[] 为单一事实源，text 由程序派生（避免与结构化分叉）。
function normalizeScriptRegistry(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const scenes = (Array.isArray(src.scenes) ? src.scenes : []).filter(
    (s) => s && typeof s === "object" && clean(s.location, 60),
  );
  const normScenes = scenes.map((s, i) => ({
    id: clean(s.id, 20) || idOf("SP", i),
    location: clean(s.location, 60),
    timeOfDay: clean(s.timeOfDay, 40),
    intExt: clean(s.intExt, 10),
    beats: (Array.isArray(s.beats) ? s.beats : []).map((b) => {
      const item = b && typeof b === "object" ? b : {};
      const kind = item.kind === "dialogue" ? "dialogue" : "action";
      return {
        kind,
        // 动作行：画面/动作描述（心理描写须已外化为可拍动作）
        text: clean(item.text, 800),
        // 对白行
        speaker: clean(item.speaker, 40),
        mode: ["speech", "inner", "off"].includes(item.mode) ? item.mode : "speech",
        parenthetical: clean(item.parenthetical, 60),
      };
    }).filter((b) => (b.kind === "dialogue" ? b.speaker && b.text : b.text)),
  }));
  return {
    scenes: normScenes,
    text: clean(src.text, 40000),
    humanConfirmed: src.humanConfirmed === true,
    updatedAt: clean(src.updatedAt, 40),
  };
}

const NORMALIZERS = {
  visualBible: normalizeVisualBible,
  narrativeSkeleton: normalizeNarrativeSkeleton,
  imageBindings: normalizeImageBindings,
  characterRegistry: normalizeCharacterRegistry,
  propRegistry: normalizePropRegistry,
  sceneRegistry: normalizeSceneRegistry,
  transitionRegistry: normalizeTransitionRegistry,
  soundRegistry: normalizeSoundRegistry,
  scriptRegistry: normalizeScriptRegistry,
};

export function isRegistryKind(kind) {
  return Object.prototype.hasOwnProperty.call(NORMALIZERS, kind);
}

// 归一化任意来源（LLM 输出 / 用户编辑 / 旧任务推导）的注册表数据；未知 kind 抛错
export function normalizeRegistry(kind, data) {
  const fn = NORMALIZERS[kind];
  if (!fn) throw new Error(`未知注册表类型：${kind}`);
  return fn(data);
}

// 给注册表盖时间戳（store 写入前统一调用）
export function touchRegistry(kind, data) {
  return normalizeRegistry(kind, { ...data, updatedAt: new Date().toISOString() });
}
