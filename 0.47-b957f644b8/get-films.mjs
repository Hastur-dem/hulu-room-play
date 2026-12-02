// Downloads the selected numbered files using the same 0.47 invitation as the player.
// Requires Node.js 18 or newer. All network requests are HTTPS to this fixed edition.
import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';
import { mkdtemp, open, rmdir, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

const edition = new URL('https://hastur-dem.github.io/hulu-room-play/0.47-b957f644b8/');
const publicProof = Buffer.from('02d01d0d8df490aa7d77b384548ca05668fd0e37e2d980630ada0e5354ad0a03', 'hex');
const rounds = {
  "320": [
    {
      "number": "01",
      "packet": "film-aff931822ed98b923ce1059e.bin",
      "bytes": 250691,
      "sha256": "831da7a036fa2ab1c711c4532a0bc14580a6b7029e14c94be91ddcb1b7ee08ab"
    },
    {
      "number": "02",
      "packet": "film-0070667dc6590a4f4c775a5e.bin",
      "bytes": 265535,
      "sha256": "9c0efac99a9d5f87426249fd15d36c40c93bb55425873dd5971bcd1021b496a6"
    },
    {
      "number": "03",
      "packet": "film-885da590f6d78d2a89ff4075.bin",
      "bytes": 251477,
      "sha256": "8c82b64a004aa0ac946f756a1d081a85ba5a37908214435510af9a6bbd1f076e"
    }
  ],
  "390": [
    {
      "number": "04",
      "packet": "film-b460e21d78eeef30ec0f1930.bin",
      "bytes": 377739,
      "sha256": "472c9fed327e65de92a2cef6eaca6e3fb9d8f22c8fd5e4de2f01acf13f499370"
    },
    {
      "number": "05",
      "packet": "film-e6dac43e26e64b7554b34c3e.bin",
      "bytes": 360643,
      "sha256": "60b9d05fa7a5e7bd85168e019a200ccce5d49fa0bcbbf9a69446ecc27f147bb2"
    },
    {
      "number": "06",
      "packet": "film-4eb4aa13bd8c5f90c48f1733.bin",
      "bytes": 360485,
      "sha256": "6b222df7239e646a8c4101814ef201440748777073e74816cdafe92fa3ea24ee"
    }
  ]
};

class Notice extends Error {}
const usage = '用法：node get-films.mjs [320|390]。默认取 320 首看组。启动后从标准输入粘贴邀请，不要在命令行参数里填写邀请。';

function receiveLink() {
  return new Promise((resolve, reject) => {
    const sink = new Writable({ write(_chunk, _encoding, done) { done(); } });
    const reader = createInterface({
      input: process.stdin, output: sink, terminal: Boolean(process.stdin.isTTY),
      historySize: 0, crlfDelay: Infinity
    });
    if (process.stdin.isTTY) process.stderr.write('请粘贴完整的 0.47 好友链接，然后按回车。输入不回显。\n');
    reader.once('line', line => { resolve(line.trim()); reader.close(); });
    reader.once('SIGINT', () => reader.close());
    reader.once('close', () => { reject(new Notice('没有收到链接，已退出。')); });
  });
}

function invitation(link) {
  let url;
  try { url = new URL(link); } catch { throw new Notice('请使用 0.47 好友网址。'); }
  const route = url.pathname.slice(edition.pathname.length);
  if (url.origin !== edition.origin || !url.pathname.startsWith(edition.pathname) ||
      !['', 'index.html', 'study/', 'study/index.html'].includes(route) ||
      url.username || url.password) throw new Notice('这份工具只接受原 0.47 好友网址。');
  const fragment = url.hash.slice(1);
  if (!/^[A-Za-z0-9_-]{43}$/.test(fragment)) throw new Notice('邀请不完整，请从分享处重新复制完整链接。');
  const supplied = createHash('sha256').update('hulu-047-shoulder-observe:' + fragment).digest();
  if (!timingSafeEqual(publicProof, supplied)) throw new Notice('此邀请不适用于这组视频。');
  const key = Buffer.from(fragment, 'base64url');
  if (key.length !== 32) throw new Notice('邀请无效。');
  return key;
}

async function fetchPacket(clip) {
  const url = new URL('study/' + clip.packet, edition);
  for (let attempt = 1; attempt <= 3; attempt++) {
    let response;
    try {
      response = await fetch(url, {
        redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
        signal: AbortSignal.timeout(20000)
      });
      if (response.ok) {
        const expected = clip.bytes + 28;
        const length = response.headers.get('content-length');
        const encoding = response.headers.get('content-encoding');
        if (length && (!encoding || encoding === 'identity') && Number(length) !== expected) {
          throw new Notice('片段长度不符，已停止。');
        }
        const body = Buffer.from(await response.arrayBuffer());
        if (body.length !== expected) throw new Notice('片段没有完整下载。');
        return body;
      }
      if (response.status < 500 && response.status !== 429) throw new Notice('片段暂时无法取回，请从原好友网址重试。');
      await response.body?.cancel();
    } catch (error) {
      if (error instanceof Notice) throw error;
    }
    if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 450 * attempt));
  }
  throw new Notice('连接原站失败，未保存视频。');
}

async function obtain(clip, key) {
  const packet = await fetchPacket(clip);
  let clear;
  try {
    const aes = createDecipheriv('aes-256-gcm', key, packet.subarray(0, 12));
    aes.setAAD(Buffer.from(clip.packet, 'ascii'));
    aes.setAuthTag(packet.subarray(-16));
    clear = Buffer.concat([aes.update(packet.subarray(12, -16)), aes.final()]);
  } catch { throw new Notice('片段校验失败，未保存视频。'); }
  if (clear.length !== clip.bytes || createHash('sha256').update(clear).digest('hex') !== clip.sha256) {
    throw new Notice('视频与固定原片的指纹不符，未保存视频。');
  }
  return { number: clip.number, clear };
}

async function save(group, clips) {
  const directory = await mkdtemp(join(process.cwd(), 'Muse-047-' + group + '-'));
  const owned = [];
  try {
    for (const { number, clear } of clips) {
      const file = join(directory, number + '.mp4');
      const handle = await open(file, 'wx', 0o600);
      owned.push(file);
      try { await handle.writeFile(clear); } finally { await handle.close(); }
    }
  } catch {
    for (const file of owned) await unlink(file).catch(() => {});
    await rmdir(directory).catch(() => {});
    throw new Notice('无法保存完整一组视频。已有文件保持原样。');
  }
  console.log('已保存 ' + clips.length + ' 段编号 MP4：' + basename(directory));
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) { console.log(usage); return; }
  const group = args[0] || '320';
  if (args.length > 1 || !Object.hasOwn(rounds, group)) throw new Notice(usage);
  if (typeof fetch !== 'function') throw new Notice('请用 Node.js 18 或更高版本运行。');
  const key = invitation(await receiveLink());
  const clips = [];
  try {
    for (const clip of rounds[group]) clips.push(await obtain(clip, key));
  } finally { key.fill(0); }
  await save(group, clips);
}

main().catch(error => {
  console.error(error instanceof Notice ? error.message : '取片未完成。请检查网络和当前目录的写入权限。');
  process.exitCode = 1;
});
