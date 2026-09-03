import fs from "node:fs";

const path = "W:/server/templates/image_opening_frame.json";
const wf = JSON.parse(fs.readFileSync(path, "utf8"));

wf["392"] = { class_type: "LoadImage", inputs: { image: "placeholder_char3.png" } };
wf["393"] = { class_type: "LoadImage", inputs: { image: "placeholder_char4.png" } };
wf["371"].inputs.image4 = ["392", 0];
wf["371"].inputs.image5 = ["393", 0];

fs.writeFileSync(path, JSON.stringify(wf, null, 2), "utf8");
console.log("模板已扩展：新增 LoadImage 392/393，采样器 image4/image5 已接线");
console.log("image 输入:", JSON.stringify(Object.fromEntries(Object.entries(wf["371"].inputs).filter(([k]) => k.startsWith("image")))));
