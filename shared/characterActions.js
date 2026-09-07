// 角色动作目录：Quaternius Universal Animation Library 的 46 个动作（绑定 GLB 内的 clip 名）。
// 供 LLM 布局时给每个角色选动作、供 Block3DEditor 按名播放。name 必须与绑定 GLB 的 clip 名完全一致。
// A_TPose 是参考 T-pose（不可用），已排除。
export const CHARACTER_ACTIONS = [
  { name: "Idle_Loop", label: "站立待机", loop: true },
  { name: "Idle_Talking_Loop", label: "站立说话", loop: true },
  { name: "Idle_Torch_Loop", label: "举火把", loop: true },
  { name: "Walk_Loop", label: "行走", loop: true },
  { name: "Walk_Formal_Loop", label: "正式行走", loop: true },
  { name: "Jog_Fwd_Loop", label: "慢跑", loop: true },
  { name: "Sprint_Loop", label: "冲刺跑", loop: true },
  { name: "Crouch_Idle_Loop", label: "蹲着", loop: true },
  { name: "Crouch_Fwd_Loop", label: "蹲着移动", loop: true },
  { name: "Sitting_Idle_Loop", label: "坐着待机", loop: true },
  { name: "Sitting_Talking_Loop", label: "坐着说话", loop: true },
  { name: "Sitting_Enter", label: "坐下", loop: false },
  { name: "Sitting_Exit", label: "起身", loop: false },
  { name: "Fixing_Kneeling", label: "单膝跪地", loop: false },
  { name: "Punch_Enter", label: "进入战斗姿态", loop: false },
  { name: "Punch_Jab", label: "刺拳攻击", loop: false },
  { name: "Punch_Cross", label: "勾拳攻击", loop: false },
  { name: "Sword_Idle", label: "持剑待机", loop: true },
  { name: "Sword_Attack", label: "挥剑攻击", loop: false },
  { name: "Sword_Attack_RM", label: "挥剑攻击·变体", loop: false },
  { name: "Pistol_Idle_Loop", label: "持枪待机", loop: true },
  { name: "Pistol_Aim_Neutral", label: "持枪瞄准", loop: false },
  { name: "Pistol_Aim_Down", label: "持枪瞄准下方", loop: false },
  { name: "Pistol_Aim_Up", label: "持枪瞄准上方", loop: false },
  { name: "Pistol_Shoot", label: "开枪", loop: false },
  { name: "Pistol_Reload", label: "换弹", loop: false },
  { name: "Hit_Chest", label: "被击中胸口", loop: false },
  { name: "Hit_Head", label: "被击中头部", loop: false },
  { name: "Death01", label: "倒地死亡", loop: false },
  { name: "Push_Loop", label: "推搡", loop: true },
  { name: "Interact", label: "互动", loop: false },
  { name: "PickUp_Table", label: "从桌上拿起", loop: false },
  { name: "Jump_Start", label: "起跳", loop: false },
  { name: "Jump_Loop", label: "原地跳跃", loop: true },
  { name: "Jump_Land", label: "落地", loop: false },
  { name: "Roll", label: "翻滚", loop: false },
  { name: "Roll_RM", label: "翻滚·变体", loop: false },
  { name: "Dance_Loop", label: "跳舞", loop: true },
  { name: "Driving_Loop", label: "驾驶", loop: true },
  { name: "Swim_Fwd_Loop", label: "游泳", loop: true },
  { name: "Swim_Idle_Loop", label: "水中待机", loop: true },
  { name: "Spell_Simple_Idle_Loop", label: "施法待机", loop: true },
  { name: "Spell_Simple_Enter", label: "施法起手", loop: false },
  { name: "Spell_Simple_Shoot", label: "施法发射", loop: false },
  { name: "Spell_Simple_Exit", label: "施法收招", loop: false },
];

export const CHARACTER_ACTION_NAMES = CHARACTER_ACTIONS.map((a) => a.name);

export const CHARACTER_ACTION_TEXT = CHARACTER_ACTIONS.map(
  (a) => `${a.name}（${a.label}${a.loop ? "·循环" : "·单次"}）`,
).join("、");

// 动作名 → 中文标签（找不到原样返回）。
export function actionLabel(name) {
  const found = CHARACTER_ACTIONS.find((a) => a.name === name);
  return found ? found.label : String(name || "");
}
