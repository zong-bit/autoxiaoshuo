import fs from "node:fs";
import path from "node:path";

// 极简 ZIP 流式打包（store 模式，不压缩）：MP4 本身已是压缩流，再 deflate 收益趋零。
// 用 data descriptor（GPBF bit3）边读边算 CRC32，无需两遍读文件、无需预知 CRC。
// 零依赖，供 GET /api/jobs/:id/download 直接把任务已生成视频打包成 zip 流式响应。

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

function writeStr(buf, offset, text) {
  return buf.write(text, offset, "utf8");
}

// entries: [{ name（zip 内路径）, filePath（磁盘绝对路径） }]
// 返回 Promise，在 res.end 后 resolve；出错时 destroy 响应。
export function streamZip(res, entries) {
  return new Promise((resolve, reject) => {
    const central = [];
    let offset = 0;
    let index = 0;

    const nextFile = () => {
      if (index >= entries.length) return finish();
      const entry = entries[index];
      index += 1;
      let stat;
      try {
        stat = fs.statSync(entry.filePath);
      } catch {
        return nextFile(); // 文件已被删，跳过
      }
      const nameBuf = Buffer.from(entry.name, "utf8");
      const { dosTime, dosDate } = dosDateTime(stat.mtime);
      // Local file header（30 字节 + 名字），flag bit3＝CRC/大小写在数据后的 descriptor
      const local = Buffer.alloc(30 + nameBuf.length);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(0x08, 6);
      local.writeUInt16LE(0, 8); // store
      local.writeUInt16LE(dosTime, 10);
      local.writeUInt16LE(dosDate, 12);
      local.writeUInt32LE(0, 14); // crc placeholder
      local.writeUInt32LE(0, 18); // csize placeholder
      local.writeUInt32LE(0, 22); // usize placeholder
      local.writeUInt16LE(nameBuf.length, 26);
      local.writeUInt16LE(0, 28);
      nameBuf.copy(local, 30);
      const localHeaderOffset = offset;
      offset += local.length;
      if (!res.write(local)) {
        // 背压：等 drain 再开流
        res.once("drain", () => streamBody(stat));
      } else {
        streamBody(stat);
      }

      function streamBody(fileStat) {
        let crc = 0;
        let written = 0;
        const read = fs.createReadStream(entry.filePath);
        read.on("data", (chunk) => {
          crc = crc32Update(crc, chunk);
          written += chunk.length;
          if (!res.write(chunk)) {
            read.pause();
            res.once("drain", () => read.resume());
          }
        });
        read.on("error", () => {
          read.destroy();
          nextFile();
        });
        read.on("end", () => {
          offset += written;
          // data descriptor：sig + crc + csize + usize
          const desc = Buffer.alloc(16);
          desc.writeUInt32LE(0x08074b50, 0);
          desc.writeUInt32LE(crc, 4);
          desc.writeUInt32LE(written, 8);
          desc.writeUInt32LE(written, 12);
          offset += desc.length;
          res.write(desc);
          central.push({ nameBuf, crc, size: written, dosTime, dosDate, localHeaderOffset });
          nextFile();
        });
      }
    };

    const finish = () => {
      // Central directory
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
    };

    res.on("error", reject);
    nextFile();
  });
}

export function zipNameFor(jobId, count) {
  return `${jobId}_${count}段成片.zip`.replace(/[^\w.\-一-龥]/g, "_");
}

export function baseName(p) {
  return path.basename(p);
}
