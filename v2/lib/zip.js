// v2 自己的 ZIP 流式打包（store 模式，不压缩）：MP4/PNG 本身已是压缩流，再 deflate 收益趋零。
// 用途：GET /api/jobs/<id>/download/all —— 把某任务的全部成片打包成一个 zip 流式响应（不塞进 JSON）。
//
// 设计要点（与「贴 Content-Length」这条验收对齐）：
//   · store 模式下 zip 的总字节数是**可预先精确算出**的（本地头 30+名长 / 数据 / 描述符 16 / 中央目录 46+名长 / EOCD 22），
//     所以先 stat 所有文件、算出精确总长并写 Content-Length，再 begin 流式写数据——响应头是真实长度，不是猜的。
//   · 用 data descriptor（GPBF bit3）边读边算 CRC32，无需两遍读文件。
// 零依赖，只做结构（打包字节），不解读内容。
import fs from "node:fs";
import { createReadStream } from "node:fs";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32Update(crc, buf) {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const d = new Date(date);
  const year = Math.max(1980, d.getFullYear());
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const dosDate = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { dosTime, dosDate };
}

// 先 stat，丢掉读不到的文件；返回可打包的条目（带 name/nameBuf/size/mtime）。
// 支持两种来源：磁盘文件（filePath）与**内存内容**（content:Buffer，例如包裹内的「说明.txt」）。
export function planZipEntries(entries) {
  const planned = [];
  const now = new Date();
  for (const entry of entries || []) {
    if (Buffer.isBuffer(entry.content)) {
      planned.push({
        name: String(entry.name),
        nameBuf: Buffer.from(entry.name, "utf8"),
        content: entry.content,
        size: entry.content.length,
        mtime: now,
        ...dosDateTime(now),
      });
      continue;
    }
    let stat;
    try {
      stat = fs.statSync(entry.filePath);
      if (!stat.isFile()) continue;
    } catch {
      continue; // 文件不存在 → 如实跳过（不塞空条目）
    }
    planned.push({
      name: String(entry.name),
      nameBuf: Buffer.from(entry.name, "utf8"),
      filePath: entry.filePath,
      size: stat.size,
      mtime: stat.mtime,
      ...dosDateTime(stat.mtime),
    });
  }
  return planned;
}

// store 模式下 zip 的精确总字节数。
export function zipTotalBytes(planned) {
  let total = 0;
  for (const entry of planned) {
    total += 30 + entry.nameBuf.length; // local header
    total += entry.size;                // 数据
    total += 16;                        // data descriptor
    total += 46 + entry.nameBuf.length; // central directory header
  }
  return total + 22; // EOCD
}

// 把 planned 条目流式写进 res（**自行写响应头**：Content-Type + Content-Length + Content-Disposition）。
// 返回 Promise，在 res.end 后 resolve。
export function streamZipResponse(res, planned, { contentType = "application/zip", contentDisposition = "" } = {}) {
  const total = zipTotalBytes(planned);
  const headers = { "Content-Type": contentType, "Content-Length": total };
  if (contentDisposition) headers["Content-Disposition"] = contentDisposition;
  res.writeHead(200, headers);

  return new Promise((resolve, reject) => {
    const central = [];
    let offset = 0;
    let index = 0;

    const nextFile = () => {
      if (index >= planned.length) return finish();
      const entry = planned[index];
      index += 1;
      const local = Buffer.alloc(30 + entry.nameBuf.length);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(0x08, 6); // bit3：CRC/大小写在数据后的 descriptor
      local.writeUInt16LE(0, 8);    // store
      local.writeUInt16LE(entry.dosTime, 10);
      local.writeUInt16LE(entry.dosDate, 12);
      local.writeUInt32LE(0, 14);
      local.writeUInt32LE(0, 18);
      local.writeUInt32LE(0, 22);
      local.writeUInt16LE(entry.nameBuf.length, 26);
      local.writeUInt16LE(0, 28);
      entry.nameBuf.copy(local, 30);
      const localHeaderOffset = offset;
      offset += local.length;
      if (!res.write(local)) res.once("drain", () => streamBody(entry, localHeaderOffset));
      else streamBody(entry, localHeaderOffset);
    };

    function streamBody(entry, localHeaderOffset) {
      // 内存内容（说明.txt 之类）：直接写，CRC 一次算完。
      if (entry.content) {
        const crc = crc32Update(0, entry.content);
        const written = entry.content.length;
        if (!res.write(entry.content)) res.once("drain", () => writeDescriptorAndNext(entry, localHeaderOffset, crc, written));
        else writeDescriptorAndNext(entry, localHeaderOffset, crc, written);
        return;
      }
      let crc = 0;
      let written = 0;
      const read = createReadStream(entry.filePath);
      read.on("data", (chunk) => {
        crc = crc32Update(crc, chunk);
        written += chunk.length;
        if (!res.write(chunk)) {
          read.pause();
          res.once("drain", () => read.resume());
        }
      });
      read.on("error", () => { read.destroy(); nextFile(); });
      read.on("end", () => writeDescriptorAndNext(entry, localHeaderOffset, crc, written));
    }

    // 数据后写 data descriptor（bit3：CRC/大小在这里），再记中央目录、下一篇。
    function writeDescriptorAndNext(entry, localHeaderOffset, crc, written) {
      offset += written;
      const desc = Buffer.alloc(16);
      desc.writeUInt32LE(0x08074b50, 0);
      desc.writeUInt32LE(crc, 4);
      desc.writeUInt32LE(written, 8);
      desc.writeUInt32LE(written, 12);
      offset += desc.length;
      res.write(desc);
      central.push({ nameBuf: entry.nameBuf, crc, size: written, dosTime: entry.dosTime, dosDate: entry.dosDate, localHeaderOffset });
      nextFile();
    }

    function finish() {
      const cdStart = offset;
      for (const c of central) {
        const head = Buffer.alloc(46 + c.nameBuf.length);
        head.writeUInt32LE(0x02014b50, 0);
        head.writeUInt16LE(20, 4);
        head.writeUInt16LE(20, 6);
        head.writeUInt16LE(0x08, 8);
        head.writeUInt16LE(0, 10);
        head.writeUInt16LE(c.dosTime, 12);
        head.writeUInt16LE(c.dosDate, 14);
        head.writeUInt32LE(c.crc, 16);
        head.writeUInt32LE(c.size, 20);
        head.writeUInt32LE(c.size, 24);
        head.writeUInt16LE(c.nameBuf.length, 28);
        head.writeUInt16LE(0, 30);
        head.writeUInt16LE(0, 32);
        head.writeUInt16LE(0, 34);
        head.writeUInt16LE(0, 36);
        head.writeUInt32LE(0, 38);
        head.writeUInt32LE(c.localHeaderOffset, 42);
        c.nameBuf.copy(head, 46);
        offset += head.length;
        res.write(head);
      }
      const cdSize = offset - cdStart;
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(0, 4);
      eocd.writeUInt16LE(0, 6);
      eocd.writeUInt16LE(central.length, 8);
      eocd.writeUInt16LE(central.length, 10);
      eocd.writeUInt32LE(cdSize, 12);
      eocd.writeUInt32LE(cdStart, 16);
      eocd.writeUInt16LE(0, 20);
      res.write(eocd);
      res.end();
      resolve();
    }

    res.on("error", reject);
    nextFile();
  });
}

// 安全化 zip 文件名（保留中文/字母数字/点/下划线/连字符）。
export function safeZipName(name) {
  return String(name || "package.zip").replace(/[^\w.\-\u4e00-\u9fff]/g, "_") || "package.zip";
}

// zip 文件名（段数 + 档位标签写清；中文按 RFC 5987 由调用方编码）。
export function zipBaseName(jobId, segmentCount, tierLabel) {
  return safeZipName(`${jobId}_${tierLabel}_全部${segmentCount}段.zip`);
}
