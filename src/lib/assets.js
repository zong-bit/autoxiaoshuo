export function assetAvailable(item, images) {
  const type = String(item.type || "");
  const name = String(item.name || "").trim();
  const list = images || [];
  if (type === "scene") {
    if (name === "场景" && list.some((image) => image.kind === "scene")) return true;
    return list.some((image) => {
      const label = String(image.label || "").trim();
      return (
        label === name ||
        (name.length >= 2 && label.includes(name)) ||
        (label.length >= 2 && name.includes(label))
      );
    });
  }
  if (type === "character") {
    if (/主要人物/.test(name) && list.some((image) => image.kind === "character")) return true;
    const aliases = /女主|女主角/.test(name)
      ? ["女主", "女一", "女一裸体"]
      : /男主|男主角/.test(name)
        ? ["男主", "男一", "裸体男一", "男一只漏阴茎"]
        : /女配/.test(name)
          ? ["女配", "女二", "女二裸体"]
          : /男配/.test(name)
            ? ["男配", "男二", "男二裸体"]
            : [name];
    return list.some((image) => {
      const label = String(image.label || "").trim();
      if (!label) return false;
      if (image.kind === "startFrame" || image.kind === "lastFrame") return label === name;
      return aliases.some(
        (alias) =>
          alias &&
          (label === alias || (alias.length >= 2 && label.includes(alias))),
      );
    });
  }
  return list.some((image) => String(image.label || "").trim() === name);
}
