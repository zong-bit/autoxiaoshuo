export function splitUnits(text) {
  return (text || "")
    .replace(/\r\n/g, "\n")
    .split(/(?<=[。！？!?；;])\s*|\n+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

export function extractUnits(units, start, end) {
  const first = Math.max(1, Number(start) || 1);
  const last = Math.min(units.length, Number(end) || units.length);
  if (first > last) return "";
  return units.slice(first - 1, last).join("");
}

export function chunkUnits(units, maxChars = 7000, overlap = 4) {
  const chunks = [];
  let current = [];
  let currentLength = 0;
  for (const unit of units) {
    const nextLength = currentLength + unit.length + 1;
    if (current.length && nextLength > maxChars) {
      chunks.push(current);
      const tail = current.slice(-overlap);
      current = [...tail];
      currentLength = tail.reduce((sum, item) => sum + item.length + 1, 0);
    }
    current.push(unit);
    currentLength += unit.length + 1;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

export function sentenceIndexLabel(units, index) {
  const unit = units[index - 1] || "";
  return unit.length > 34 ? `${unit.slice(0, 34)}…` : unit;
}

  export function isDialogueCandidate(text) {
  const value = String(text || "").trim();
  if (!value) return false;
  if (/^(导演指令|导演笔记|导演说明|表演|动作|台词|画面|机位|镜头|旁白|场景|时间|灯光|音乐|音效|[ABCD]机切|[ABCD]机位)/.test(value)) {
    return false;
  }
  if (/^[ABCD]?机(切|位|继续|保持|特写|中景|近景|全景|过肩|转)/.test(value)) {
    return false;
  }
    return value.length >= 2;
  }

  export function pickCharacterImage(images, name, sourceText = "") {
    const target = String(name || "").trim();
    const candidates = (images || []).filter((image) => {
      const label = String(image.label || "").trim();
      return label.includes(target) || (target && target.includes(label));
    });
    if (!candidates.length) return null;
    const exact = candidates.find(
      (image) => String(image.label || "").trim() === target,
    );
    if (exact) return exact;
    // 妆容/造型多变体：标签括号里的造型描述出现在本段原文中 → 优先选它
    // （如「宗馨薇（绷带装）」且片段文本提到绷带装）
    if (sourceText) {
      const contextual = candidates.find((image) => {
        const m = String(image.label || "").match(/[（(]([^）)]+)[）)]/);
        return m && sourceText.includes(m[1]);
      });
      if (contextual) return contextual;
    }
    const clothed = candidates.find(
      (image) => !/(裸|脱|无衣|赤|只穿)/.test(String(image.label || "")),
    );
    if (clothed) return clothed;
    return candidates[0];
  }
  
  export function splitByShotMarkers(text) {
  const value = String(text || "");
  const markerRe =
    /(^|\n)\s*#{1,6}\s*【?\s*镜头\s*[一二三四五六七八九十\d]+[】]?[^\n]*\n?/g;
  const matches = [...value.matchAll(markerRe)];
  if (matches.length < 2) return [];
  const blocks = [];
  for (let i = 0; i < matches.length; i += 1) {
    const start = matches[i].index;
    const end = i + 1 < matches.length ? matches[i + 1].index : value.length;
    const prefix = i === 0 ? value.slice(0, start) : "";
    const block = `${prefix}${value.slice(start, end)}`.trim();
    const titleMatch = matches[i][0].match(/镜头\s*[一二三四五六七八九十\d]+/);
    if (block) {
      blocks.push({
        title: titleMatch ? titleMatch[0] : `镜头${i + 1}`,
        storyText: block,
      });
    }
  }
  return blocks;
}

export function extractDialogueDetails(text, castList) {
  const value = String(text || "");
  const found = [];
  const castNames = [
    ...new Set(
      (Array.isArray(castList) ? castList : [])
        .map((name) => String(name || "").trim())
        .filter(
          (name) =>
            name &&
            name.length >= 2 &&
            name.length <= 12 &&
            !/[，。！？；：、（）()\s]/.test(name),
        ),
    ),
  ];
  const castSet = new Set(castNames);
  const refineByCast = (candidate) => {
    const speaker = String(candidate || "").trim();
    if (!speaker) return "";
    if (!castNames.length || castSet.has(speaker)) return speaker;
    const startsWith = castNames.filter((name) => speaker.startsWith(name));
    if (startsWith.length) return startsWith.sort((a, b) => b.length - a.length)[0];
    const extendsTo = castNames.filter((name) => name.startsWith(speaker));
    if (extendsTo.length) return extendsTo.sort((a, b) => b.length - a.length)[0];
    const contained = castNames
      .filter((name) => speaker.includes(name))
      .sort((a, b) => speaker.indexOf(a) - speaker.indexOf(b) || b.length - a.length);
    if (contained.length) return contained[0];
    return speaker;
  };
  const matchCastInWindow = (windowText) => {
    if (!castNames.length || !windowText) return "";
    const hits = [];
    for (const name of castNames) {
      let idx = windowText.indexOf(name);
      while (idx >= 0) {
        hits.push({ name, idx });
        idx = windowText.indexOf(name, idx + 1);
      }
    }
    if (!hits.length) return "";
    hits.sort((a, b) => b.idx - a.idx || b.name.length - a.name.length);
    const last = hits[0];
    if (/[对朝向冲]$/.test(windowText.slice(0, last.idx))) {
      const earlier = hits.find((h) => h.idx + h.name.length <= last.idx);
      return earlier ? earlier.name : "";
    }
    return last.name;
  };
  const speechContextRe =
    /(?:说|道|问|答|喊|叫|吼|念|读|回应|回答|开口|响起|嘀咕|咕哝|低声|轻声|大声|传来|自言自语|嘟囔|念叨|喃喃|低吼|嘶吼|吼叫|呼喊|吩咐|命令|催促|安慰|质问|追问|叹了口气|叹道|笑道|笑着说|苦笑|轻笑|冷笑|嗤笑|喘着气|喘了口气|哽咽|抽泣)[：:）)]?\s*$/;
  const writtenContextRe =
    /(?:写|涂|刻|印|标|贴|喷|描|绣|显示|打出|弹出|亮|浮|闪|挂|吊|悬|收到|发来|回|落款|署名|签名)[着了出成是]?\s*[^“"「『\n]{0,6}$/;
  const simileContextRe =
    /(?:就像|像|好像|好似|如同|仿佛|好比|犹如|宛如|恰似|类似|例如|比如|诸如|所谓|想起|记得|回忆到?)[^“"「『\n]{0,14}$/;
  const messageContextRe =
    /(?:短信|微信|消息|字条|纸条|便签|留言|弹幕|字幕|告示|标语|横幅|标题|邮件|聊天记录|对话框|诈骗|话术|梗|流行语|口头禅|座右铭)[^“"「『\n]{0,10}$/;
  const categoryAfterRe =
    /^(?:这样|这种|这类|之类|一样|似的|般的|的话|的短信|的消息|的字|的句子|的口吻|的语气|的骗局|的套路|的开场白|这[一二三四五六七八九十百\d]+个?字|那[一二三四五六七八九十百\d]+个?字|[一二三四五六七八九十\d]+个字)/;
  const isNonSpeechQuote = (quoteIndex, quoteLength) => {
    const before = value.slice(Math.max(0, quoteIndex - 22), quoteIndex);
    const after = value.slice(quoteIndex + quoteLength, quoteIndex + quoteLength + 8);
    if (categoryAfterRe.test(after.replace(/^[”"」』]/, "").trim())) return true;
    if (speechContextRe.test(before)) return false;
    if (simileContextRe.test(before)) return true;
    if (messageContextRe.test(before)) return true;
    if (writtenContextRe.test(before)) return true;
    return false;
  };
  const ONOMATOPOEIA_RE =
    /^[当咣哐哗砰嗖嗡咔嚓吱呀扑咚啷呜嗷嘶哒滴轰隆咧噗嘣乒乓唰飒锵滋嗒砰咚]{1,4}[—\-！!。.，,~～\s]*$/;
  const SCRIPT_HEADER_SPEAKER =
    /第[一二三四五六七八九十百\d]+[场幕章]|动作|对白|名称|描述|设计|内外景|内景|外景|时间|地点|人物|道具|服装|音效|配乐|氛围|镜头|机位|画面|场景/;
  const VO_CONTEXT_RE = /画外音|V\.?\s?O\.?|（\s*OS\s*）|\(\s*OS\s*\)|脑内声音?|内心独白|心声|旁白/;
  const INNER_CONTEXT_RE = /心(?:里|中|底|下)?(?:想|说|念|道|嘀咕|琢磨|盘算|呐喊|追问)|(?:暗|默默|悄悄)(?:想|念|说|道)|内心(?:独白|声音)|心声|心里话|自忖|腹诽/;
  const SPEAKER_BLACKLIST =
    /^(?:他|她|它|他们|她们|它们|对方|那人|那人影|众人|人群|声音|电话|手机|铃声|广播|喇叭|音箱|扬声器|脑内|内心|观众|读者|我|你|您)$/;
  const SPEAKER_MEDIUM_RE =
    /短信|微信|消息|字条|纸条|便签|留言|弹幕|字幕|告示|标语|横幅|标题|邮件|聊天|对话框|诈骗|话术|招牌|牌子|屏幕|手机|电话|广播|喇叭|扬声器|字幕机|提示音/;
  const SPEAKER_NOISE_RE =
    /仿佛|好像|似乎|像是|正在|接着|然后|于是|突然|忽然|终于|刚才|随后|低声|轻声|大声|沙哑|平静|冷冷|缓缓|小声|急促|再次|又|再|也|还|都|只|便|就|却/;
  const SPEAKER_ACTION_RE =
    /(?:微微一笑|点了点头|点点头|点了一下头|摇了摇头|摇摇头|摆了摆手|摆摆手|笑了笑|咧嘴一笑|拍了拍[^：:，。\s]{0,8}|摸了摸[^：:，。\s]{0,6}|擦了擦[^：:，。\s]{0,6}|握住[^：:，。\s]{0,6}|接过[^：:，。\s]{0,6}|放下[^：:，。\s]{0,4}|转过身|转过头|回过头|回身|回头|抬头|低头|凑近|凑到[^：:，。\s]{0,6}|皱了皱眉|皱眉|挑眉|挑了挑眉|眯起眼|眯了眯眼|翻了个白眼|耸了耸肩|顿了顿|停了停|沉默片刻|犹豫片刻|深吸一口气|吸了口气|喘了口气|松了口气|咬着牙|咬了咬牙|含着泪|红着眼|站起身|起身|坐下|在[^：:，。\s]{1,8}?(?:里|中|旁|边|前|后|上)|望着[^：:，。\s]{0,8}|看着[^：:，。\s]{0,8}|看向[^：:，。\s]{0,6}|盯着[^：:，。\s]{0,6}|打量[^：:，。\s]{0,6})?/;
  const SPEAKER_TAIL_RE =
    /(?:的声音|的嗓音)?(?:微微一笑|点点头|点了一下头|摇摇头|摆摆手|笑了笑|咧嘴一笑|拍了拍[^：:，。\s]{0,8}|转过身|转过头|回过头|回头|抬头|低头|凑近|皱了皱眉|皱眉|挑眉|眯起眼|耸了耸肩|顿了顿|沉默片刻|犹豫片刻|深吸一口气|喘了口气|松了口气|咬着牙|咬了咬牙|含着泪|站起身|起身|在[^：:，。\s]{1,8}?(?:里|中|旁|边|前|后|上)|望着[^：:，。\s]{0,8}|看着[^：:，。\s]{0,8}|看向[^：:，。\s]{0,6}|盯着[^：:，。\s]{0,6})?(?:半睡半醒|睡眼惺忪|有气无力|断断续续|不紧不慢|低声|轻声|大声|急促|沙哑|平静地?|冷冷地?|淡淡地?|缓缓地?|小声|温柔地?|疲惫地?|无力地?|无奈地?|慌张地?|惊讶地?|惊喜地?|愤怒地?|兴奋地?|郑重地?|认真地?|随意地?|敷衍地?)?(?:地|的)?(?:自言自语|喃喃|低吼|嘶吼|回答|追问|反问|接话|插嘴|解释|补充|吩咐|命令|催促|安慰|呵斥|训斥|怒斥|感叹|感慨|说道|喊道|叫道|吼道|笑道|哭道|应道|回道|叹道|笑着说|笑着问|笑着道|开口道|叹了口气|笑了笑|说|道|问|答|喊|叫|吼|嘀咕|咕哝|嘟囔|念叨|喃喃|开口|回应|念|读)?[：:，,]?\s*$/;
  const SPEAKER_LEADING_CONNECTOR_RE =
    /^(?:然后|接着|于是|随后|而后|这时|此刻|突然|忽然|终于|只见|只听|听得|闻声|顿了顿|犹豫片刻|沉默片刻|半晌后?)+/;
  const SPEAKER_ADVERB_TAIL =
    /(?:半睡半醒|睡眼惺忪|有气无力|断断续续|不紧不慢|自言自语|喃喃|低声|轻声|小声|大声|高声|急促|沙哑|平静|冷冷|淡淡|缓缓|温柔|疲惫|无力|无奈|慌张|惊讶|惊喜|愤怒|兴奋|郑重|严肃|认真|随意|敷衍|干涩|发颤|颤抖|哽咽|叹了口气|叹气|笑了笑|笑了|皱眉|皱了皱眉|挑眉|眯起|眯着|瞪着|看着|盯着|转向|对着|朝|向|冲|跟|和|与|被)$/;
  const SPEAKER_ADVERB_SPLIT_RE =
    /^(?:[\u4e00-\u9fffA-Za-z0-9·]{2,4}?)(?:半睡半醒|睡眼惺忪|有气无力|断断续续|不紧不慢|自言自语|喃喃|低声|轻声|小声|大声|高声|急促|沙哑|平静|冷冷|淡淡|缓缓|温柔|疲惫|无力|无奈|慌张|惊讶|惊喜|愤怒|兴奋|郑重|严肃|认真|随意|敷衍|干涩|发颤|颤抖|哽咽|叹了口气|叹气|笑了笑|笑了|皱眉|皱了皱眉|挑眉|眯起|眯着|瞪着|看着|盯着|转向|对着|朝|向|冲|跟|和|与|被)/;

  const validSpeaker = (candidate) => {
    const speaker = String(candidate || "").trim();
    if (!speaker || speaker.length > 12) return "";
    if (SPEAKER_BLACKLIST.test(speaker)) return "";
    if (SPEAKER_MEDIUM_RE.test(speaker)) return "";
    if (SPEAKER_NOISE_RE.test(speaker)) return "";
    if (SCRIPT_HEADER_SPEAKER.test(speaker)) return "";
    if (/^(?:机位|镜头|时间|00|\d|画面|描述|[ABCD]机)/.test(speaker)) return "";
    if (/[，。！？；：、（）()\s]/.test(speaker)) return "";
    if (
      speaker.length > 1 &&
      /^[他们她它我您咱祂]/.test(speaker) &&
      !/^(?:他|她|它|我|你|您|咱|祂)(?:们)?(?:妈|爸|爹|娘|哥|姐|弟|妹|叔|婶|爷|奶|婆|公|妻|夫|老板|上司|师父|师傅|老师|同学|朋友)/.test(speaker)
    ) {
      return "";
    }
    if (/^(?:那|这)(?:个|位|道|声音|嗓音|道声音)/.test(speaker)) return "";
    if (/^(?:一个|某个|哪个|另一个|对方|旁白|有人|来人)$/.test(speaker)) return "";
    if (/声音$/.test(speaker) && !/^[^\u4e00-\u9fff]/.test(speaker) && speaker.length <= 5) {
      if (!/^(?:陌生|神秘|低沉|沙哑|苍老|稚嫩|冰冷|温柔)?(?:男声|女声|童声|声音)$/.test(speaker)) return "";
    }
    if (/^(?:半晌|片刻|这才|随即|顿时|猛地|一开口|脱口)/.test(speaker)) return "";
    return speaker;
  };

  const extractSpeakerBefore = (quoteIndex) => {
    let before = value.slice(Math.max(0, quoteIndex - 34), quoteIndex);
    let lastBoundary = -1;
    for (const ch of ["”", '"', "」", "』", "。", "！", "？", "；", "\n", "…"]) {
      const pos = before.lastIndexOf(ch);
      if (pos > lastBoundary) lastBoundary = pos;
    }
    if (lastBoundary >= 0) before = before.slice(lastBoundary + 1);
    const tailMatch = before.match(SPEAKER_TAIL_RE);
    if (tailMatch && tailMatch[0].length) {
      let namePart = before.slice(0, before.length - tailMatch[0].length).trim();
      namePart = namePart.replace(SPEAKER_LEADING_CONNECTOR_RE, "").trim();
      const speaker = refineByCast(validSpeaker(namePart));
      if (speaker) return speaker;
      if (castNames.length) {
        const castHit = matchCastInWindow(before);
        if (castHit) return castHit;
      }
      if (namePart.length > 5) {
        const splitMatch = namePart.match(SPEAKER_ADVERB_SPLIT_RE);
        if (splitMatch) {
          const short = refineByCast(validSpeaker(splitMatch[0].replace(SPEAKER_ADVERB_TAIL, "")));
          if (short) return short;
        }
      }
    }
    const colonMatch = before.match(/([\u4e00-\u9fffA-Za-z0-9·]{1,12}?)[：:]\s*$/);
    if (colonMatch) {
      const speaker = refineByCast(validSpeaker(colonMatch[1]));
      if (speaker) return speaker;
    }
    return matchCastInWindow(before);
  };

  const extractSpeakerAfter = (quoteEndIndex) => {
    const after = value.slice(quoteEndIndex, quoteEndIndex + 30);
    const voiceNounMatch = after.match(
      /^[\s，,。！？]*([\u4e00-\u9fff]{2,6}?)的(?:尖叫声|声音|嗓音|语气|话音|低语|呼喊声|惨叫声|轻呼声)[^“"「』]{0,8}/,
    );
    if (voiceNounMatch) {
      const speaker = refineByCast(validSpeaker(voiceNounMatch[1]));
      if (speaker) return speaker;
    }
    const verbMatch = after.match(
      /^[\s，,。！？]*([\u4e00-\u9fffA-Za-z0-9·]{2,6}?)[^，。：:！?？“”「」『』]{0,10}?(?:尖叫|喊|吼|说|道|问|答|叫|回应|回答|追问|反问|接话|插嘴|嘀咕|咕哝|嘟囔|念叨|喃喃|开口|哭|应|回|解释|补充)(?:[着了道][^。！？；\s“”「』]{0,8}(?=[。！？；]|$)|(?=[。！？；\s]|$))/,
    );
    if (verbMatch) {
      const speaker = refineByCast(validSpeaker(verbMatch[1]));
      if (speaker) return speaker;
    }
    return matchCastInWindow(after);
  };

  const pushDetail = (rawText, quoteIndex, quoteLength, isVoiceover = false, presetSpeaker = "", mode = "") => {
    const text = String(rawText || "").replace(/^[“"「『]|[”"」』]$/g, "").trim();
    if (!text || ONOMATOPOEIA_RE.test(text)) return;
    if (!isDialogueCandidate(text)) return;
    let speaker = presetSpeaker;
    if (!speaker && quoteIndex != null) {
      speaker = extractSpeakerBefore(quoteIndex) || extractSpeakerAfter(quoteIndex + quoteLength);
    }
    speaker = refineByCast(speaker);
    if (found.some((item) => item.text === text)) return;
    let resolvedMode = mode;
    if (!resolvedMode) resolvedMode = isVoiceover ? "off" : "speech";
    if (resolvedMode !== "speech" && quoteIndex != null) {
      const window = value.slice(Math.max(0, quoteIndex - 20), quoteIndex);
      if (INNER_CONTEXT_RE.test(window)) resolvedMode = "inner";
    }
    found.push({ text, speaker, mode: resolvedMode, voiceover: resolvedMode !== "speech" });
  };

  for (const match of value.matchAll(/<d>\s*([^<]{1,200}?)\s*<\/d>/g)) {
    pushDetail(String(match[1] || match[0] || ""), match.index, match[0].length);
  }
  for (const match of value.matchAll(
    /\*\*[^*]{1,60}?(?:说|道|问|答|开口|回应)[^*]{0,50}?\*\*\s*([^《\r\n*]{2,200})/g,
  )) {
    const speakerMatch = String(match[0] || "").match(/\*\*([^*]{1,20}?)(?:说|道|问|答|开口|回应)/);
    pushDetail(
      String(match[1] || ""),
      match.index,
      match[0].length,
      false,
      speakerMatch ? speakerMatch[1].trim() : "",
    );
  }
  for (const match of value.matchAll(/[“"「『]([^”"」』]{1,200})[”"」』]/g)) {
    const quote = String(match[1] || "");
    if (isNonSpeechQuote(match.index, match[0].length)) continue;
    pushDetail(quote, match.index, match[0].length, VO_CONTEXT_RE.test(value.slice(Math.max(0, match.index - 34), match.index)));
  }
  const nameColonRe =
    /(?:^|\n)([\u4e00-\u9fffA-Za-z0-9_]{1,14}?)[：:]\s*(.{2,200})/g;
  for (const match of value.matchAll(nameColonRe)) {
    const speaker = refineByCast(validSpeaker(match[1].trim()));
    if (!speaker) continue;
    let text = match[2].trim();
    const innerQuote = text.match(/^[“"「『]([^”"」』]{1,200})[”"」』]/);
    if (innerQuote) {
      const quoteOffsetInMatch = match[0].indexOf(innerQuote[0]);
      const quoteOffset = match.index + (quoteOffsetInMatch >= 0 ? quoteOffsetInMatch : 0);
      if (isNonSpeechQuote(quoteOffset, innerQuote[0].length)) continue;
      text = innerQuote[1].trim();
    } else {
      text = text.replace(/^[“"「『]|[”"」』]$/g, "").trim();
    }
    if (isDialogueCandidate(text) && !found.some((item) => item.text === text)) {
      found.push({ text, speaker, voiceover: false });
    }
  }
  return found.slice(0, 40);
}

export function formatDialogueLine(item) {
  const text = String(item?.text || "").trim();
  if (!text) return "";
  if (item?.mode === "inner") return `（心声）${text}`;
  if (item?.mode === "off" || (!item?.mode && item?.voiceover)) return `（画外音）${text}`;
  return text;
}

export function stripDialogueMark(text) {
  return String(text || "").replace(/^（画外音）|^（心声）/, "").trim();
}

export function dialogueModeOf(item) {
  if (item?.mode === "inner" || item?.mode === "off" || item?.mode === "speech") return item.mode;
  return item?.voiceover ? "off" : "speech";
}

export function extractDialogueLines(text) {
  return extractDialogueDetails(text).map((item) => formatDialogueLine(item));
}

function parseDialogueLine(line) {
  if (!isDialogueCandidate(line)) return null;
  const quoteMatch = line.match(/[“"「『]([^”"」』]{1,300})[”"」』]/);
  if (quoteMatch) {
    const speakerMatch = line.match(
      /^(.{1,20}?)(?:说|道|问|答|开口|回应|低声道|喊道)[^：:]{0,20}[：:]/,
    );
    return {
      type: "dialogue",
      speaker: speakerMatch ? speakerMatch[1].trim() : "",
      text: quoteMatch[1].trim(),
    };
  }
  const colonMatch = line.match(
    /^(.{1,20}?)(?:说|道|问|答|开口|回应)[^：:]{0,20}[：:]\s*(.{2,300})$/,
  );
  if (colonMatch) {
    return {
      type: "dialogue",
      speaker: colonMatch[1].trim(),
      text: colonMatch[2].trim(),
    };
  }
  return null;
}

function parseNameColon(line) {
  const match = line.match(/^([\u4e00-\u9fffA-Za-z0-9_]{1,14}?)[：:]\s*(.{2,200})$/);
  if (!match) return null;
  const speaker = match[1].trim();
  if (/^(机位|镜头|时间|00|\d|画面|描述|[ABCD]机)/.test(speaker)) return null;
  return {
    type: "dialogue",
    speaker,
    text: match[2].trim(),
  };
}

function cleanMarkerLabel(label) {
  return label
    .replace(/^[＊*]+|[＊*]+$/g, "")
    .replace(/[。．]+$/, "")
    .trim();
}

function splitBlockBody(body) {
  const actionLines = [];
  const dialogueItems = [];
  for (const raw of String(body || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const dialogue = parseDialogueLine(line) || parseNameColon(line);
    if (dialogue) {
      dialogueItems.push(dialogue);
    } else {
      actionLines.push(line);
    }
  }
  return {
    action: actionLines.join("\n").trim(),
    dialogueItems,
  };
}

function extractStandardTimeline(text) {
  const value = String(text || "");
  const headingIndex = value.search(/\*{1,3}\s*机位时间线\s*\*{1,3}|机位时间线/);
  if (headingIndex < 0) return [];
  const section = value.slice(headingIndex);
  const cameraRe =
    /\*\*(A机|B机|C机|D机|机位[一二三四五六七八九十\d]+|镜头[一二三四五六七八九十\d]+)\*\*/g;
  const cameraMatches = [...section.matchAll(cameraRe)];
  if (!cameraMatches.length) return [];
  const items = [];
  for (let i = 0; i < cameraMatches.length; i += 1) {
    const label = cleanMarkerLabel(cameraMatches[i][1]);
    const blockStart = cameraMatches[i].index;
    const blockEnd =
      i + 1 < cameraMatches.length ? cameraMatches[i + 1].index : section.length;
    const block = section.slice(blockStart, blockEnd);
    const timeMatch = block.match(
      /(\d{1,2}:\d{2})\s*[—–-]\s*(\d{1,2}:\d{2})|(\d{1,2})\s*[—–-]\s*(\d{1,2})\s*秒/,
    );
    const startTime = timeMatch
      ? timeMatch[1] || (timeMatch[3] ? `00:0${timeMatch[3]}` : "")
      : "";
    const endTime = timeMatch
      ? timeMatch[2] || (timeMatch[4] ? `00:0${timeMatch[4]}` : "")
      : "";
    const body = block.replace(cameraMatches[i][0], "").replace(timeMatch?.[0] || "", "").trim();
    const split = splitBlockBody(body);
    const shot = {
      type: "shot",
      camera: label,
      startTime,
      endTime,
      label: timeMatch ? `${label} ${startTime}—${endTime}` : label,
      text: split.action,
    };
    items.push(shot);
    for (const dialogue of split.dialogueItems) {
      items.push({
        ...dialogue,
        camera: label,
        startTime,
        endTime,
      });
    }
  }
  return items;
}

function extractInlineTimeline(text) {
  const items = [];
  let pendingDialogueSpeaker = null;
  const parts = [];
  const markerRe = /\*\*([^*]+?)\*\*/g;
  let lastIndex = 0;
  for (const match of String(text || "").matchAll(markerRe)) {
    const before = String(text || "").slice(lastIndex, match.index).trim();
    if (before) parts.push({ type: "body", text: before });
    parts.push({ type: "marker", text: match[1].trim() });
    lastIndex = match.index + match[0].length;
  }
  const tail = String(text || "").slice(lastIndex).trim();
  if (tail) parts.push({ type: "body", text: tail });

  for (const part of parts) {
    if (part.type === "marker") {
      const label = cleanMarkerLabel(part.text);
      const speakerMatch = label.match(/^(.{1,16}?)(?:开口|说道|说|道|问|答|回应)/);
      items.push({
        type: speakerMatch ? "dialogue-intro" : "shot",
        label,
        text: "",
      });
      pendingDialogueSpeaker = speakerMatch ? speakerMatch[1].trim() : null;
      continue;
    }

    let body = part.text;
    if (pendingDialogueSpeaker) {
      items.push({
        type: "dialogue",
        speaker: pendingDialogueSpeaker,
        text: body,
      });
      pendingDialogueSpeaker = null;
      continue;
    }

    const dialogue = parseDialogueLine(body);
    if (dialogue) {
      items.push(dialogue);
      continue;
    }

    const splitIndex = body.search(
      /(?:^|\n)\s*-?\s*.{1,40}?(?:说|道|问|答|开口|回应)[^：:]{0,40}?[：:]/,
    );
    if (splitIndex >= 0) {
      const before = body.slice(0, splitIndex).trim();
      const dialogueText = body.slice(splitIndex).trim();
      const last = items[items.length - 1];
      if (before) {
        if (last && last.type === "shot") {
          last.text = last.text ? `${last.text}\n${before}` : before;
        } else {
          items.push({ type: "action", label: "", text: before });
        }
      }
      const parsed = parseDialogueLine(dialogueText);
      items.push(parsed || { type: "dialogue", speaker: "", text: dialogueText });
      continue;
    }

    const last = items[items.length - 1];
    if (last && last.type === "shot") {
      last.text = last.text ? `${last.text}\n${body}` : body;
    } else {
      items.push({ type: "action", label: "", text: body });
    }
  }
  return items;
}

export function extractStoryTimeline(text) {
  const standard = extractStandardTimeline(text);
  return standard.length ? standard : extractInlineTimeline(text);
}

const DELIVERY_TERMS = [
  { key: "气音", re: /气音|气声|几乎无声|微弱/, desc: "气音、几乎出声" },
  { key: "轻声", re: /很轻|轻声|小声|低声|小声地|轻得几乎/, desc: "轻声、小声" },
  { key: "沙哑", re: /沙哑|干哑|嘶哑|干涩/, desc: "嗓音沙哑干涩" },
  { key: "颤抖", re: /颤抖|发抖|哆嗦|声音抖/, desc: "声音颤抖" },
  { key: "耳语", re: /耳语|喃喃|呢喃|低语/, desc: "耳语般低语" },
  { key: "犹豫", re: /犹豫|迟疑|结巴|吞吞吐吐/, desc: "迟疑犹豫" },
  { key: "急促", re: /急促|慌忙|脱口而出|抢着说/, desc: "急促脱口" },
  { key: "低吼", re: /低吼|咬牙|从牙缝|冷冷地/, desc: "压着嗓子冷冷地" },
  { key: "喊叫", re: /大声|高喊|吼|大喊|尖叫|嘶喊/, desc: "放开音量喊出" },
];

export function extractDialogueDelivery(text) {
  const value = String(text || "");
  const result = new Map();
  const quoteRe = /[“"「『]([^”"」』]{1,200})[”"」』]/g;
  for (const match of value.matchAll(quoteRe)) {
    const quote = String(match[1] || "").trim();
    if (quote.length < 2) continue;
    const before = value.slice(Math.max(0, match.index - 46), match.index);
    const lineTail = value.slice(match.index, match.index + quote.length + 46);
    const context = `${before}${lineTail}`;
    const terms = [];
    for (const term of DELIVERY_TERMS) {
      if (term.re.test(context)) terms.push(term.desc);
    }
    if (!terms.length) continue;
    const existing = result.get(quote) || [];
    for (const desc of terms) {
      if (!existing.includes(desc)) existing.push(desc);
    }
    result.set(quote, existing);
  }
  const speakerColonRe =
    /(?:^|\n)([\u4e00-\u9fffA-Za-z0-9_]{1,14}?)[（(]([^）)]{2,20})[）)]\s*[：:]\s*[“"「『]([^”"」』]{1,200})[”"」』]/g;
  for (const match of value.matchAll(speakerColonRe)) {
    const annotation = String(match[2] || "");
    const quote = String(match[3] || "").trim();
    if (!quote) continue;
    const terms = [];
    for (const term of DELIVERY_TERMS) {
      if (term.re.test(annotation)) terms.push(term.desc);
    }
    if (!terms.length) continue;
    const existing = result.get(quote) || [];
    for (const desc of terms) {
      if (!existing.includes(desc)) existing.push(desc);
    }
    result.set(quote, existing);
  }
  return result;
}
