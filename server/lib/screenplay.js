import { formatDialogueLine } from "./text.js";

const SCENE_HEADER_RES = [
  /^【\s*(.+?)\s*】$/,
  /^(?:场景|场次)\s*(?:第?\s*[\d一二三四五六七八九十百千]+\s*[场幕]?)?\s*[:：、]?\s*(.+)$/,
  /^第\s*[\d一二三四五六七八九十百千]+\s*[场幕]\s*[:：、．.]\s*(.*)$/,
  /^(?:INT|EXT)[.．:：\s]+(.+)$/i,
  /^(?:内景|外景)\s*[:：]?\s*(.+)$/,
];
const TIME_HINT_RE = /(日|夜|晨|清晨|傍晚|黄昏|深夜|凌晨|黎明|内|外|室内|室外)/;

const VO_PAREN_RE = /^(画外音|旁白|O\.S\.|OS|V\.O\.|VO|off|voice[\s-]?over)/i;
const INNER_PAREN_RE = /^(心声|内心独白|内心|独白|thought|inner)/i;
const VOICEOVER_NAME_RE = /^(旁白|画外音|V\.O\.|VO|OS|Narrator|叙述者)$/i;

const DIALOGUE_LINE_RE = /^([^\s：:（()"'，。！？·—…*#>]{1,12})\s*(?:[（(]([^）)]{1,24})[）)])?\s*[：:]\s*(.+)$/;
const LEADING_VO_RE = /^[（(]\s*(画外音|旁白)\s*[）)]\s*/;
const META_SECTION_LABELS =
  /^(场景|场次|镜头分解|站位关系|动作表现|台词|表情|声音|声音\/环境音|环境音|新人物外貌|新人物|合理性|场景风格|时间|地点|旁白说明)$/;
const NON_SPEECH_CONTENT_RE = /^(无|不说话|不发声|沉默|只摇头|摇头|点头|省略号+)([，。,!！？?\s].*)?$/;

const SECTION_LABELS = [
  "场景",
  "镜头分解",
  "镜头",
  "画面",
  "站位关系",
  "动作",
  "动作表现",
  "台词",
  "表情",
  "景别",
  "机位",
  "声音/环境音",
  "环境音",
  "新人物外貌",
  "合理性",
  "场景风格",
];

const ACTION_KEYWORDS = /[打冲扑撞踢摔抓掏拔挥扫炸枪刀血追逃翻滚厮杀射击爆炸崩裂砍掐揪踹]/g;
const VOICE_ONLY_HINT_RE = /(无实体|无视觉|无形象|仅画外音|只有声音|脑内声音|不出现[在画]|不出镜)/;

const SCENE_HEADING_RE =
  /^场景\s*[\d一二三四五六七八九十]+\s*[：:]\s*(.+?)\s*(?:[（(]\s*([\d.]+)\s*[-–—~]\s*([\d.]+)\s*秒?\s*[）)])?\s*$/;
const FRAGMENT_HEADING_RE =
  /^片段\s*(\d+)\s*(?:[（(]\s*([\d.]+)\s*[-–—~]\s*([\d.]+)\s*秒?\s*[）)]|[｜|:：])\s*[：:]?\s*(.*)$/;
const SHOT_HEADING_RE = /^镜头\s*(\d+)\s*[｜|:：,.，]\s*(.*)$/;
const SHOT_LINE_RE = /^(\d+)[.、．]\s*(.+?)（([\d.]+)\s*[-–—~]\s*([\d.]+)秒）\s*[：:]\s*(.+)$/;
const GLOBAL_SKIP_HEADINGS = /^(全剧角色简表|全剧总览|角色简表|总览|角色表)/;

function stripMarkdown(line) {
  return String(line || "")
    .replace(/^#{1,6}\s*/, "")
    .replace(/^>\s*/, "")
    .trim();
}

function stripBlank(lines) {
  return lines.map((line) => String(line).replace(/\s+$/g, "")).filter((line) => line.trim());
}

function stripQuotes(text) {
  return String(text || "")
    .replace(/^[“"「『]+/, "")
    .replace(/[”"」』]+$/, "")
    .trim();
}

function fmtClock(totalSeconds) {
  const sec = Math.max(0, Math.round(totalSeconds));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function parseDialogueLine(rawLine) {
  let raw = String(rawLine || "").trim();
  raw = raw.replace(/^[-*•·]\s+/, "");
  if (!raw || raw.length > 600) return null;
  let text = raw.replace(/^△\s*/, "");
  let forcedMode = null;
  const voPrefix = text.match(LEADING_VO_RE);
  if (voPrefix) {
    forcedMode = "off";
    text = text.slice(voPrefix[0].length);
  }
  const match = text.match(DIALOGUE_LINE_RE);
  if (!match) return null;
  let speaker = String(match[1] || "").trim();
  const parenthetical = String(match[2] || "").trim();
  const content = stripQuotes(String(match[3] || ""));
  if (!content || META_SECTION_LABELS.test(speaker)) return null;
  if (NON_SPEECH_CONTENT_RE.test(content)) return null;
  let mode = forcedMode || "speech";
  if (VOICEOVER_NAME_RE.test(speaker)) {
    mode = "off";
    speaker = "";
  } else if (parenthetical) {
    if (VO_PAREN_RE.test(parenthetical)) mode = "off";
    else if (INNER_PAREN_RE.test(parenthetical)) mode = "inner";
  }
  return {
    kind: "dialogue",
    line: raw,
    speaker,
    text: content,
    mode,
    parenthetical,
  };
}

function matchSceneHeader(line) {
  const text = stripMarkdown(line);
  if (!text || text.length > 40) return null;
  for (const re of SCENE_HEADER_RES) {
    const match = text.match(re);
    if (match) {
      const name = String(match[1] || "").trim();
      return name || null;
    }
  }
  return null;
}

function estimateSeconds(item) {
  if (item.kind === "dialogue") {
    return Math.min(6.5, Math.max(1.2, item.text.length / 4)) + 0.4;
  }
  return Math.max(0.8, item.line.length * 0.12);
}

function looksLikePerson(name, castMap) {
  const clean = String(name || "").trim();
  if (!clean) return false;
  if (matchesCastName(clean, castMap)) return true;
  return /(老人|男人|女人|女孩|男孩|青年|大叔|妇人|磨刀人|安保|贩子|老板|医生|护士|警察|士兵|管家)$/.test(clean);
}

function isGroupReference(name) {
  const clean = String(name || "").trim();
  return (
    /^[一两二三四五六七八九十百\d]+\s*个/.test(clean) ||
    /^众/.test(clean) ||
    /^[几多][名个]/.test(clean) ||
    /们$/.test(clean)
  );
}

const GENERIC_LEAD_RE = /^(女主|女一|女1|男主|男一|男1|主角|主人公|女主公)$/;

function resolveAliasName(name, castMap) {
  const clean = String(name || "").trim();
  if (!clean) return clean;
  if (castMap.has(clean)) return clean;
  if (matchesCastName(clean, castMap)) {
    for (const key of castMap.keys()) {
      if (key.startsWith(clean) || clean.startsWith(key)) return key;
    }
  }
  if (GENERIC_LEAD_RE.test(clean)) {
    const female = clean.startsWith("女");
    const visual = [...castMap.values()].filter((c) => !c.voiceOnly);
    const byGender = female
      ? visual.filter((c) => /女|娘|妇|妹|姐|母/.test(c.gender) || /女/.test(c.appearance))
      : visual.filter((c) => /男|汉|哥|弟|父/.test(c.gender) || !/女/.test(c.appearance));
    const pick = byGender[0] || visual[0];
    if (pick) return pick.name;
  }
  return clean;
}

function detectPose(text) {
  const value = String(text || "");
  if (/仰面平躺|仰卧/.test(value)) return "仰卧平躺";
  if (/侧躺|侧卧/.test(value)) return "侧躺";
  if (/俯卧|趴[在着]/.test(value)) return "俯卧";
  if (/平躺|躺[在着]/.test(value)) return "平躺";
  if (/蜷缩|蜷[缩着]/.test(value)) return "蜷缩";
  if (/蹲[在着下]/.test(value)) return "蹲";
  if (/坐[在着下]/.test(value)) return "坐";
  if (/跑|冲|追/.test(value)) return "跑动";
  if (/站[在着]|站在/.test(value)) return "站";
  return "";
}

function looksStructured(text) {
  return (
    /^#{1,3}\s*片段\s*\d+/m.test(text) ||
    /\*\*(?:镜头分解|站位关系|台词|动作表现)\*\*/.test(text) ||
    /^片段\s*\d+\s*[｜|:：]/m.test(text) ||
    /^镜头\s*\d+\s*[｜|:：,，]/m.test(text) ||
    (/^画面\s*[：:]/m.test(text) && /^台词\s*[：:]/m.test(text))
  );
}

// 小说模式下输入的剧本特征检测：命中就自动按「剧本直入」解析，不再丢给 LLM 重切
export function detectScreenplay(text) {
  const value = String(text || "");
  if (!value.trim()) return false;
  if (looksStructured(value)) return true;
  // 朴素剧本：场景标题 + 至少 3 行「角色名：台词」对白，且整体对白行占比较高
  const lines = value.split(/\r?\n/).map((line) => String(line).trim()).filter(Boolean);
  const sceneHits = lines.filter((line) => matchSceneHeader(line)).length;
  const dialogueHits = lines.filter((line) => parseDialogueLine(line)).length;
  return sceneHits >= 1 && dialogueHits >= 3 && dialogueHits >= lines.length * 0.25;
}

function newScreenplayCharacter(name, { gender = "", age = "", appearance = "", source = "table" } = {}) {
  const rawName = String(name || "").trim();
  const parenMatch = rawName.match(/^(.+?)（([^）]+)）$/);
  const baseName = parenMatch ? parenMatch[1].trim() : rawName;
  const merged = `${gender} ${age} ${appearance}`;
  return {
    name: baseName || rawName,
    fullName: rawName,
    alias: parenMatch ? parenMatch[2].trim() : "",
    gender: String(gender || "").trim(),
    age: String(age || "").trim(),
    appearance: String(appearance || "").trim(),
    voiceOnly: VOICE_ONLY_HINT_RE.test(merged),
    source,
  };
}

function matchesCastName(candidate, castMap) {
  const name = String(candidate || "").trim();
  if (!name) return false;
  if (castMap.has(name)) return true;
  for (const key of castMap.keys()) {
    if (key.startsWith(name) || name.startsWith(key)) return true;
  }
  return false;
}

function characterImagePrompt(character) {
  const parts = [
    character.gender ? `${character.gender}性` : "",
    character.age,
    character.appearance,
  ].filter(Boolean);
  return `${character.name}角色全身设定图：${parts.join("，")}。写实电影质感，全身站姿自然放松，正面微侧，浅灰中性背景，面部与服装细节清晰，光线均匀，16:9。`;
}

function sceneImagePrompt(sceneName, styleText) {
  const style = String(styleText || "").trim();
  const head = style ? style.replace(/^场景风格[：:]?\s*/, "") : `${sceneName}环境`;
  return `${sceneName}场景参考图：${head}。写实电影质感，光源与氛围明确，材质细节清晰。构图要求：相机从房间斜对角拍摄，画面同时可见正墙与侧墙，侧墙向画面深处透视收缩，强烈的两点透视，画面下三分之一以上是可见地板（人物落位需要）。16:9。`;
}

function parseCastTable(lines) {
  const cast = [];
  let inTable = false;
  for (const line of lines) {
    const text = stripMarkdown(line);
    const isPipe = text.startsWith("|");
    const isWhitespaceTable = !isPipe && (text.includes("\t") || /^\S+\s{2,}\S+/.test(text));
    if (!isPipe && !isWhitespaceTable) {
      if (inTable && cast.length) break;
      continue;
    }
    inTable = true;
    const cells = isPipe
      ? text.split("|").map((cell) => cell.trim()).filter((cell) => cell !== "")
      : text.includes("\t")
        ? text.split(/\t+/).map((cell) => cell.trim()).filter((cell) => cell !== "")
        : text.split(/\s{2,}/).map((cell) => cell.trim()).filter((cell) => cell !== "");
    if (!cells.length) continue;
    if (/^[-\s:—]+$/.test(cells.join(""))) continue;
    if (cells[0] === "角色" || /^角?色?$/.test(cells[0])) continue;
    const [name, gender = "", age = "", ...appearanceParts] = cells;
    if (!name) continue;
    cast.push(newScreenplayCharacter(name, { gender, age, appearance: appearanceParts.join("，") }));
  }
  return cast;
}

function parseStructuredScreenplay(text, { duration }) {
  const warnings = [];
  const lines = stripBlank(String(text || "").split(/\r?\n/));
  const castMap = new Map();
  const scenes = [];
  let currentScene = null;
  let currentFragment = null;
  let section = null;
  let globalMode = null;

  const ensureScene = () => {
    if (!currentScene) {
      currentScene = { name: `场景 ${scenes.length + 1}`, startSec: null, endSec: null, style: "", fragments: [], extras: [] };
      scenes.push(currentScene);
    }
    return currentScene;
  };
  const ensureFragment = () => {
    const scene = ensureScene();
    if (!currentFragment) {
      currentFragment = { title: "", startSec: null, endSec: null, sections: {} };
      scene.fragments.push(currentFragment);
    }
    return currentFragment;
  };
  const pushSectionLine = (line) => {
    const fragment = ensureFragment();
    if (!section) {
      fragment.sections["动作表现"] = [...(fragment.sections["动作表现"] || []), line];
      return;
    }
    fragment.sections[section] = [...(fragment.sections[section] || []), line];
  };

  for (const rawLine of lines) {
    const headingMatch = rawLine.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      const heading = stripMarkdown(headingMatch[2]);
      if (GLOBAL_SKIP_HEADINGS.test(heading)) {
        globalMode = heading;
        currentScene = null;
        currentFragment = null;
        section = null;
        continue;
      }
      const sceneMatch = heading.match(SCENE_HEADING_RE);
      if (sceneMatch) {
        currentScene = {
          name: String(sceneMatch[1] || "").trim() || `场景 ${scenes.length + 1}`,
          startSec: sceneMatch[2] ? Number(sceneMatch[2]) : null,
          endSec: sceneMatch[3] ? Number(sceneMatch[3]) : null,
          style: "",
          fragments: [],
          extras: [],
        };
        scenes.push(currentScene);
        currentFragment = null;
        section = null;
        globalMode = null;
        continue;
      }
      const fragmentMatch = heading.match(FRAGMENT_HEADING_RE);
      if (fragmentMatch) {
        const scene = ensureScene();
        currentFragment = {
          title: String(fragmentMatch[4] || "").trim(),
          startSec: fragmentMatch[2] ? Number(fragmentMatch[2]) : null,
          endSec: fragmentMatch[3] ? Number(fragmentMatch[3]) : null,
          sections: {},
          shots: [],
        };
        scene.fragments.push(currentFragment);
        section = null;
        globalMode = null;
        continue;
      }
      continue;
    }
    const bare = stripMarkdown(rawLine);
    if (!bare || /^[-—─]{3,}$/.test(bare)) continue;

    // 朴素「场景N：名称」行（同时退出角色简表全局模式）
    const sceneMatch = bare.match(SCENE_HEADING_RE);
    if (sceneMatch) {
      currentScene = {
        name: String(sceneMatch[1] || "").trim() || `场景 ${scenes.length + 1}`,
        startSec: sceneMatch[2] ? Number(sceneMatch[2]) : null,
        endSec: sceneMatch[3] ? Number(sceneMatch[3]) : null,
        style: "",
        fragments: [],
        extras: [],
      };
      scenes.push(currentScene);
      currentFragment = null;
      section = null;
      globalMode = null;
      continue;
    }

    // 朴素「片段N｜标题」行（竖线/冒号分隔，时间轴可写可不写）
    const fragmentMatch = bare.match(FRAGMENT_HEADING_RE);
    if (fragmentMatch) {
      const scene = ensureScene();
      currentFragment = {
        title: String(fragmentMatch[4] || "").trim(),
        startSec: fragmentMatch[2] ? Number(fragmentMatch[2]) : null,
        endSec: fragmentMatch[3] ? Number(fragmentMatch[3]) : null,
        sections: {},
        shots: [],
      };
      scene.fragments.push(currentFragment);
      section = null;
      globalMode = null;
      continue;
    }

    // 朴素「镜头N｜标题」行 → 当前片段下的镜头单元（镜头内的画面/表情/台词随后归入）
    const shotMatch = bare.match(SHOT_HEADING_RE);
    if (shotMatch) {
      const fragment = ensureFragment();
      fragment.shots = fragment.shots || [];
      fragment.shots.push({
        no: Number(shotMatch[1]),
        title: String(shotMatch[2] || "").trim(),
        line: bare,
        items: [],
      });
      section = "镜头分解";
      continue;
    }

    // 朴素「全剧角色简表」行（无 markdown 标题，表格按空白分隔）
    if (GLOBAL_SKIP_HEADINGS.test(bare)) {
      globalMode = bare;
      currentScene = null;
      currentFragment = null;
      section = null;
      continue;
    }
    if (globalMode === "全剧角色简表" || /角色简表|角色表/.test(globalMode || "")) {
      const castRows = parseCastTable([bare]);
      for (const character of castRows) castMap.set(character.name, character);
      continue;
    }
    if (globalMode) continue;

    // 朴素小节「画面：」「表情：」「台词：」「站位关系：」等（无粗体标记）
    const plainSection = bare.match(/^([^：:]{1,8})[：:]\s*(.*)$/);
    if (plainSection) {
      const label = String(plainSection[1] || "").trim();
      const rest = String(plainSection[2] || "").trim();
      if (/^(场景风格|场景延续|场景说明)$/.test(label)) {
        const scene = ensureScene();
        scene.style = scene.style ? `${scene.style} ${rest}` : rest;
        section = null;
        continue;
      }
      if (SECTION_LABELS.includes(label)) {
        const fragment = ensureFragment();
        section = label;
        if (rest && !/^无[。.!！？?]*$/.test(rest)) {
          fragment.sections[label] = [...(fragment.sections[label] || []), rest];
        }
        const curShot = fragment.shots && fragment.shots[fragment.shots.length - 1];
        if (curShot) curShot.items.push({ label, text: rest, line: rawLine.trim() });
        continue;
      }
    }

    const boldSection = bare.match(/^\*\*([^*]+)\*\*\s*[：:]?\s*(.*)$/);
    if (boldSection) {
      const label = String(boldSection[1] || "").trim();
      const rest = String(boldSection[2] || "").trim();
      if (/^(场景风格|场景延续|场景说明)$/.test(label)) {
        const scene = ensureScene();
        scene.style = scene.style ? `${scene.style} ${rest}` : rest;
        section = null;
        continue;
      }
      if (SECTION_LABELS.includes(label)) {
        const fragment = ensureFragment();
        section = label;
        if (rest && !/^无[。.!！？?]*$/.test(rest)) fragment.sections[label] = [...(fragment.sections[label] || []), rest];
        continue;
      }
      continue;
    }

    const bullet = bare.replace(/^[-*•·]\s+/, "");
    if (bullet && bullet !== "无") {
      pushSectionLine(bullet);
    }
  }

  const castNames = new Set(castMap.keys());
  for (const scene of scenes) {
    for (const fragment of scene.fragments) {
      for (const line of fragment.sections["新人物外貌"] || []) {
        const match = line.match(/^([^：:]{1,12})[：:]\s*(.+)$/);
        if (!match) continue;
        const name = String(match[1] || "").trim();
        if (!name || SECTION_LABELS.includes(name)) continue;
        castNames.add(name);
        if (!castMap.has(name)) {
          castMap.set(name, newScreenplayCharacter(name, { appearance: String(match[2] || "").trim(), source: "inline" }));
        }
      }
    }
  }

  const segments = [];
  const emittedCharacters = new Set();
  for (const scene of scenes) {
    const fragments = scene.fragments.filter((fragment) => Object.keys(fragment.sections).length);
    if (!fragments.length) continue;
    fragments.forEach((fragment, index) => {
      const dialogueItems = [];
      for (const line of fragment.sections["台词"] || []) {
        const parsed = parseDialogueLine(line);
        if (parsed) {
          parsed.speaker = resolveAliasName(parsed.speaker, castMap);
          dialogueItems.push(parsed);
        }
      }
      const positionLines = (fragment.sections["站位关系"] || []).map((line) => {
        const match = line.match(/^([^：:]{1,14})[：:]\s*(.+)$/);
        if (!match) return null;
        const rawName = String(match[1] || "").trim();
        if (isGroupReference(rawName)) return null;
        const name = resolveAliasName(rawName, castMap);
        if (!looksLikePerson(name, castMap)) return null;
        const rest = String(match[2] || "").trim();
        return { name, position: rest, state: detectPose(rest) };
      });
      const characterPositions = positionLines.filter(Boolean);
      const speakers = dialogueItems
        .map((item) => item.speaker)
        .filter(Boolean)
        .filter((name) => {
          if (castMap.has(name)) return !castMap.get(name).voiceOnly;
          return true;
        });
      for (const name of speakers) castNames.add(name);
      const characters = [...new Set([...characterPositions.map((item) => item.name), ...speakers])];

      const shotLines = [
        ...(fragment.shots || []).map((shot) => {
          const usableItems = shot.items.filter(
            (item) => String(item.text || "").trim() && !/^无[。.!！？?]*$/.test(String(item.text || "").trim()),
          );
          const itemText = usableItems.map((item) => `${item.label}：${item.text}`).join("\n");
          const desc = usableItems.map((item) => item.text).join("；");
          return {
            name: shot.title ? `镜头${shot.no}｜${shot.title}` : `镜头${shot.no}`,
            startSec: null,
            endSec: null,
            desc: desc || shot.title,
            line: itemText ? `${shot.line}\n${itemText}` : shot.line,
          };
        }),
        ...(fragment.sections["镜头分解"] || []).map((line) => {
          const match = line.match(SHOT_LINE_RE);
          if (match) {
            return {
              name: String(match[2] || "").trim(),
              startSec: Number(match[3]),
              endSec: Number(match[4]),
              desc: String(match[5] || "").trim(),
              line,
            };
          }
          return { name: "", startSec: null, endSec: null, desc: line, line };
        }),
      ];

      const sceneSettingLine = String(fragment.sections["场景"]?.[0] || "").trim();
      const isNewSubScene = /新场景/.test(sceneSettingLine);
      // 片段标题里硬编码的时间轴（如「片段1（0-10秒）」）只当作用户预设，实际时长一律以设置里的 defaultDuration 为准，
      // 否则用户把默认时长改成 15 秒后，旧剧本里残留的 0-10 秒会把分段打回 10 秒。
      const segmentDuration = Math.max(4, Number(duration) || 10);
      const segmentStart = (scene.startSec ?? 0) + index * segmentDuration;

      const storyTextParts = [];
      if (index === 0) {
        storyTextParts.push(`【场景】${scene.name}${scene.style ? `。场景风格：${scene.style}` : ""}`);
      } else if (sceneSettingLine && !isNewSubScene) {
        storyTextParts.push(`【场景】${scene.name}·${sceneSettingLine}`);
      }
      if (shotLines.length) {
        storyTextParts.push(`【镜头分解】\n${shotLines.map((shot) => shot.line).join("\n")}`);
      }
      if (characterPositions.length) {
        storyTextParts.push(`【站位】\n${characterPositions.map((item) => `${item.name}：${item.position}${item.state ? `，${item.state}` : ""}`).join("\n")}`);
      }
      for (const label of ["动作表现", "表情", "声音/环境音", "环境音"]) {
        const items = fragment.sections[label];
        if (items?.length) storyTextParts.push(`【${label}】\n${items.join("\n")}`);
      }
      if (dialogueItems.length) {
        storyTextParts.push(
          `【台词】\n${dialogueItems
            .map((item) => `${item.speaker || "画外音"}${item.parenthetical ? `（${item.parenthetical}）` : item.mode === "off" ? "（画外音）" : item.mode === "inner" ? "（心声）" : ""}："${item.text}"`)
            .join("\n")}`,
        );
      }
      const storyText = storyTextParts.join("\n\n");

      const actionText = (fragment.sections["动作表现"] || []).join("");
      const actionHits = (actionText.match(ACTION_KEYWORDS) || []).length;
      const mode = actionHits >= 3 ? "武戏" : "文戏";
      const contentType = dialogueItems.length && (actionText || shotLines.length)
        ? "台词+动作"
        : dialogueItems.length
          ? "台词"
          : "动作";

      const dialogueDetails = dialogueItems.map((item) => ({
        text: item.text,
        speaker: item.speaker,
        mode: item.mode,
        voiceover: item.mode === "off",
        ...(item.parenthetical ? { note: item.parenthetical } : {}),
      }));

      const imagePrompts = [];
      if (index === 0) {
        imagePrompts.push({
          type: "scene",
          name: scene.name,
          prompt: sceneImagePrompt(scene.name, scene.style),
          needsGeneration: true,
          reason: "剧本场景风格描述",
        });
      }
      for (const name of characters) {
        const character = castMap.get(name);
        if (!character || character.voiceOnly) continue;
        if (emittedCharacters.has(name)) continue;
        emittedCharacters.add(name);
        imagePrompts.push({
          type: "character",
          name,
          prompt: characterImagePrompt(character),
          needsGeneration: true,
          reason: "剧本角色外貌表",
        });
      }

      const segmentIndex = segments.length + 1;
      segments.push({
        id: `seg_${segmentIndex}`,
        title: fragment.title ? `片段${segmentIndex}：${fragment.title}` : `${scene.name} ${index + 1}/${fragments.length}`,
        summary: storyText.replace(/\s+/g, " ").slice(0, 60),
        mode,
        durationSeconds: segmentDuration,
        scene: scene.name,
        newScene: index === 0 || isNewSubScene,
        sceneDurationSeconds:
          scene.startSec != null && scene.endSec != null
            ? Math.round(scene.endSec - scene.startSec)
            : fragments.length * segmentDuration,
        primaryCamera: "主视角",
        camera: "主视角",
        cameraDesc: "",
        contentType,
        tailFramePrediction: "",
        startTime: fmtClock(segmentStart),
        endTime: fmtClock(segmentStart + segmentDuration),
        shots: [],
        characterPositions,
        endingPositions: [],
        stateChanges: [],
        nextStateSummary: "",
        timeSkip: null,
        startUnit: 0,
        endUnit: 0,
        characters,
        imageIds: [],
        imageUsage: {},
        imagePrompts,
        needsLastFrame: true,
        dialogueDetails,
        dialogueLines: dialogueDetails.map((item) => formatDialogueLine(item)).filter(Boolean),
        dialogueManual: dialogueDetails.length > 0,
        dialogueLLMAttributed: true,
        needsReenrich: true,
        sceneStyle: scene.style || "",
        screenplayShots: shotLines.map((shot) => ({
          camera: shot.name || `镜头${shot.startSec ?? ""}`,
          cameraDesc: shot.desc,
          startTime: shot.startSec != null ? fmtClock(shot.startSec) : "",
          endTime: shot.endSec != null ? fmtClock(shot.endSec) : "",
          action: shot.desc,
        })),
        storyText,
        fitCheck: {
          fits: true,
          estimatedSeconds: segmentDuration,
          reason: `剧本导入：片段预设 ${segmentDuration} 秒（台词 ${dialogueItems.length} 句 / 站位 ${characterPositions.length} 人）`,
          contentType,
        },
      });
    });
  }

  const visualCast = [...castMap.values()].filter((character) => !character.voiceOnly);
  if (!visualCast.length) warnings.push("没有解析到角色外貌表（建议在开头附「# 全剧角色简表」Markdown 表格），角色设定图将依赖 LLM 从剧情推断");
  if (!segments.length) warnings.push("没有解析到「## 片段」或分段内容，请检查剧本结构");
  return { segments, scenes: scenes.map((scene) => scene.name), warnings, cast: [...castMap.values()] };
}

function parsePlainScreenplay(text, { duration }) {
  const lines = stripBlank(String(text || "").split(/\r?\n/));
  const warnings = [];
  const scenes = [];
  let current = null;
  let implicitIndex = 0;

  for (const line of lines) {
    const headerName = matchSceneHeader(line);
    if (headerName) {
      current = { name: headerName, items: [] };
      scenes.push(current);
      continue;
    }
    if (!current) {
      implicitIndex += 1;
      current = { name: `场景 ${implicitIndex}`, items: [] };
      scenes.push(current);
      if (implicitIndex === 1) warnings.push("开头没有识别到场景标题（如「场景一：客厅 夜」或「【客厅 夜】」），已自动命名为「场景 1」");
    }
    const dialogue = parseDialogueLine(line);
    if (dialogue) current.items.push(dialogue);
    else current.items.push({ kind: "action", line: stripMarkdown(line) });
  }

  const dialogueTotal = scenes.reduce(
    (sum, scene) => sum + scene.items.filter((item) => item.kind === "dialogue").length,
    0,
  );
  if (!dialogueTotal) {
    warnings.push("没有识别到「角色名：台词」格式的对白行，请检查剧本格式（对白写成「角色名：内容」，冒号用中文或英文均可）");
  }

  const segments = [];
  const target = Math.max(4, Number(duration) || 10);
  const hardMax = target * 1.3;

  for (const scene of scenes) {
    if (!scene.items.length) continue;
    let chunks = [];
    let buffer = [];
    let bufferSeconds = 0;
    for (const item of scene.items) {
      const seconds = estimateSeconds(item);
      if (buffer.length && bufferSeconds + seconds > hardMax) {
        chunks.push(buffer);
        buffer = [];
        bufferSeconds = 0;
      }
      buffer.push(item);
      bufferSeconds += seconds;
      if (bufferSeconds >= target && item.kind === "action") {
        chunks.push(buffer);
        buffer = [];
        bufferSeconds = 0;
      }
    }
    if (buffer.length) chunks.push(buffer);
    chunks = chunks.filter((chunk) => chunk.length);
    if (!chunks.length) continue;

    let sceneClock = 0;
    chunks.forEach((chunk, chunkIndex) => {
      const dialogueItems = chunk.filter((item) => item.kind === "dialogue");
      const actionCount = chunk.length - dialogueItems.length;
      const estimated = Math.round(chunk.reduce((sum, item) => sum + estimateSeconds(item), 0));
      const speakers = [...new Set(dialogueItems.map((item) => item.speaker).filter(Boolean))];
      const actionHits = (chunk.map((item) => item.line).join("").match(ACTION_KEYWORDS) || []).length;
      const mode = actionHits >= 3 ? "武戏" : "文戏";
      const contentType = dialogueItems.length && actionCount ? "台词+动作" : dialogueItems.length ? "台词" : "动作";
      const storyText = chunk.map((item) => item.line).join("\n");
      const dialogueDetails = dialogueItems.map((item) => ({
        text: item.text,
        speaker: item.speaker,
        mode: item.mode,
        voiceover: item.mode === "off",
        ...(item.parenthetical ? { note: item.parenthetical } : {}),
      }));
      const startTime = fmtClock(sceneClock);
      sceneClock += target;
      segments.push({
        id: `seg_${segments.length + 1}`,
        title: `${scene.name} ${chunkIndex + 1}/${chunks.length}`,
        summary: storyText.replace(/\s+/g, " ").slice(0, 60),
        mode,
        durationSeconds: target,
        scene: scene.name,
        newScene: chunkIndex === 0,
        sceneDurationSeconds: chunks.length * target,
        primaryCamera: "主视角",
        camera: "主视角",
        cameraDesc: "",
        contentType,
        tailFramePrediction: "",
        startTime,
        endTime: fmtClock(sceneClock),
        shots: [],
        characterPositions: [],
        endingPositions: [],
        stateChanges: [],
        nextStateSummary: "",
        timeSkip: null,
        startUnit: 0,
        endUnit: 0,
        characters: speakers,
        imageIds: [],
        imageUsage: {},
        imagePrompts: [],
        needsLastFrame: true,
        dialogueDetails,
        dialogueLines: dialogueDetails.map((item) => formatDialogueLine(item)).filter(Boolean),
        dialogueManual: dialogueDetails.length > 0,
        dialogueLLMAttributed: true,
        needsReenrich: true,
        storyText,
        fitCheck: {
          fits: true,
          estimatedSeconds: estimated || target,
          reason: `剧本导入：预排 ${estimated || target} 秒（台词 ${dialogueItems.length} 句 / 动作 ${actionCount} 拍）`,
          contentType,
        },
      });
    });
  }

  return { segments, scenes: scenes.map((scene) => scene.name), warnings, cast: [] };
}

export function parseScreenplay(rawText, { duration = 10 } = {}) {
  const text = String(rawText || "");
  if (!text.trim()) {
    return { segments: [], scenes: [], warnings: ["剧本内容为空"], cast: [] };
  }
  if (looksStructured(text)) {
    return parseStructuredScreenplay(text, { duration });
  }
  return parsePlainScreenplay(text, { duration });
}
