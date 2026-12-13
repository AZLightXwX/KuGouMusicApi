/**
 * @fileoverview 酷狗概念版 /song/url/new 在线加密音频解密工具
 *
 * 适用链路：en_ekey -> AES-256-CBC 解封 -> Base64 -> EncV1/EncV2 EKey 派生
 * -> RC4-like 或 Map-like 音频流解密。
 *
 * 本模块只提供内存中的密钥派生和解密，不下载文件、不读写磁盘，也不会修改
 * 传入的加密 Buffer。仅供处理调用者有权访问和转换的资源。
 *
 * @module util/kugou_decrypt
 */

const crypto = require('crypto');
const { TextDecoder } = require('util');

const APP_KEYS = {
  lite: 'LnT6xpN3khm36zse0QzvmgTZ3waWdRSA',
  standard: 'OIlwieks28dk2k092lksi2UIkp',
};
const TEA_DELTA = 0x9e3779b9;
const QMC_V2_PREFIX = Buffer.from('QQMusic EncV2,Key:', 'ascii');
const QMC_V2_KEY1 = Buffer.from([0x33, 0x38, 0x36, 0x5a, 0x4a, 0x59, 0x21, 0x40, 0x23, 0x2a, 0x24, 0x25, 0x5e, 0x26, 0x29, 0x28]);
const QMC_V2_KEY2 = Buffer.from([0x2a, 0x2a, 0x23, 0x21, 0x28, 0x23, 0x24, 0x25, 0x26, 0x5e, 0x61, 0x31, 0x63, 0x5a, 0x2c, 0x54]);
const RC4_FIRST_SEGMENT = 128;
const RC4_SEGMENT = 5120;

function u32(value) {
  return value >>> 0;
}

function toBuffer(input, label) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array || input instanceof ArrayBuffer) return Buffer.from(input);
  throw new TypeError(`${label} 必须是 Buffer、Uint8Array 或 ArrayBuffer`);
}

function decodeBase64Strict(input, label = 'Base64') {
  const text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input);
  const compact = text.replace(/[\r\n\t ]/g, '');
  if (!compact || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    throw new Error(`${label} 格式无效`);
  }
  const decoded = Buffer.from(compact, 'base64');
  const canonicalInput = compact.replace(/=+$/, '');
  const canonicalOutput = decoded.toString('base64').replace(/=+$/, '');
  if (canonicalInput !== canonicalOutput) throw new Error(`${label} 的非规范填充位无效`);
  return decoded;
}

function normalizeAppKey(platform) {
  const appKey = APP_KEYS[platform];
  if (!appKey) throw new Error(`不支持的平台：${platform}`);
  return appKey.length >= 32 ? appKey.substring(0, 32) : appKey.padEnd(32, '0');
}

/**
 * 解封接口返回的 en_ekey。
 *
 * @param {string|Buffer} enEkey info.en_ekey（Base64 + AES-256-CBC 封装）
 * @param {'lite'|'standard'} [platform='lite'] 客户端平台，当前实测样本为 lite
 * @returns {{text: string, raw: Buffer}} 明文 EKey 及其 Base64 解码结果
 */
function unwrapEkey(enEkey, platform = 'lite') {
  const ciphertext = decodeBase64Strict(enEkey, 'en_ekey');
  const key = Buffer.from(normalizeAppKey(platform), 'utf8');
  const iv = key.subarray(0, 16);
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  decipher.setAutoPadding(true);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
  const raw = decodeBase64Strict(text, 'AES 解封后的 EKey');
  return { text, raw };
}

function teaDecryptBlock(block, key) {
  let v0 = block.readUInt32BE(0);
  let v1 = block.readUInt32BE(4);
  const k = [key.readUInt32BE(0), key.readUInt32BE(4), key.readUInt32BE(8), key.readUInt32BE(12)];
  let sum = Math.imul(TEA_DELTA, 16) >>> 0;
  for (let i = 0; i < 16; i++) {
    let t = u32(((v0 << 4) + k[2]) ^ u32(v0 + sum) ^ u32((v0 >>> 5) + k[3]));
    v1 = u32(v1 - t);
    t = u32(((v1 << 4) + k[0]) ^ u32(v1 + sum) ^ u32((v1 >>> 5) + k[1]));
    v0 = u32(v0 - t);
    sum = u32(sum - TEA_DELTA);
  }
  const out = Buffer.alloc(8);
  out.writeUInt32BE(v0, 0);
  out.writeUInt32BE(v1, 4);
  return out;
}

function decryptTencentTea(input, key) {
  if (input.length % 8 !== 0 || input.length < 16) throw new Error('TC-TEA 输入长度无效');
  let dest = teaDecryptBlock(input.subarray(0, 8), key);
  const padLen = dest[0] & 7;
  const outLen = input.length - 1 - padLen - 2 - 7;
  if (outLen < 0) throw new Error('TC-TEA 填充无效');
  const out = Buffer.alloc(outLen);
  let ivPrev = Buffer.alloc(8);
  let ivCur = Buffer.from(input.subarray(0, 8));
  let inputPos = 8;
  let destIdx = 1 + padLen;

  function cryptBlock() {
    if (inputPos + 8 > input.length) throw new Error('TC-TEA 输入被截断');
    ivPrev = ivCur;
    ivCur = Buffer.from(input.subarray(inputPos, inputPos + 8));
    for (let i = 0; i < 8; i++) dest[i] ^= ivCur[i];
    dest = teaDecryptBlock(dest, key);
    inputPos += 8;
    destIdx = 0;
  }

  for (let salt = 1; salt <= 2; ) {
    if (destIdx < 8) {
      destIdx++;
      salt++;
    } else {
      cryptBlock();
    }
  }

  let outPos = 0;
  while (outPos < outLen) {
    if (destIdx < 8) {
      out[outPos] = dest[destIdx] ^ ivPrev[destIdx];
      destIdx++;
      outPos++;
    } else {
      cryptBlock();
    }
  }

  for (let zero = 1; zero <= 7; ) {
    if (destIdx < 8) {
      if (dest[destIdx] !== ivPrev[destIdx]) throw new Error('TC-TEA 尾部零字节校验失败');
      destIdx++;
      zero++;
    } else {
      cryptBlock();
    }
  }
  return out;
}

function simpleMakeKey(salt, length) {
  const out = Buffer.alloc(length);
  for (let i = 0; i < length; i++) out[i] = Math.floor(Math.abs(Math.tan(salt + i * 0.1)) * 100) & 0xff;
  return out;
}

function deriveKeyV1(raw) {
  if (raw.length < 16) throw new Error('EKey 数据过短');
  const simple = simpleMakeKey(106, 8);
  const teaKey = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) {
    teaKey[i * 2] = simple[i];
    teaKey[i * 2 + 1] = raw[i];
  }
  return Buffer.concat([raw.subarray(0, 8), decryptTencentTea(raw.subarray(8), teaKey)]);
}

function deriveKeyV2(raw) {
  const stage1 = decryptTencentTea(raw, QMC_V2_KEY1);
  const stage2 = decryptTencentTea(stage1, QMC_V2_KEY2);
  return decodeBase64Strict(stage2, 'EncV2 内层 Base64');
}

/**
 * 从 AES 解封后的明文 EKey 派生最终音频密钥，支持 EncV1 和 EncV2。
 *
 * @param {string|Buffer} ekeyText unwrapEkey 返回的 text
 * @returns {Buffer} 最终音频密钥
 */
function deriveQmcKey(ekeyText) {
  let raw = decodeBase64Strict(ekeyText, 'QMC EKey');
  if (raw.length >= QMC_V2_PREFIX.length && raw.subarray(0, QMC_V2_PREFIX.length).equals(QMC_V2_PREFIX)) {
    raw = deriveKeyV2(raw.subarray(QMC_V2_PREFIX.length));
  }
  return deriveKeyV1(raw);
}

class MapCipher {
  constructor(key) {
    this.key = key;
  }

  mask(offset) {
    const period = offset > 0x7fff ? offset % 0x7fff : offset;
    const index = (period * period + 71214) % this.key.length;
    const value = this.key[index];
    const rotation = ((index & 7) + 4) % 8;
    return ((value << rotation) | (value >> rotation)) & 0xff;
  }

  decrypt(input, offset = 0) {
    const out = Buffer.from(input);
    for (let i = 0; i < out.length; i++) out[i] ^= this.mask(offset + i);
    return out;
  }
}

class Rc4Cipher {
  constructor(key) {
    this.key = key;
    this.n = key.length;
    this.box = Array.from({ length: this.n }, (_, i) => i & 0xff);
    let j = 0;
    for (let i = 0; i < this.n; i++) {
      j = (j + this.box[i] + key[i]) % this.n;
      [this.box[i], this.box[j]] = [this.box[j], this.box[i]];
    }
    this.hash = 1;
    for (const value of key) {
      if (value === 0) continue;
      const next = Math.imul(this.hash, value) >>> 0;
      if (next === 0 || next <= this.hash) break;
      this.hash = next;
    }
  }

  segmentSkip(id) {
    const seed = this.key[id % this.n];
    const denominator = (id + 1) * seed;
    if (denominator === 0) return 0;
    const value = (this.hash / denominator) * 100;
    if (!Number.isFinite(value)) return 0;
    return Math.floor(value) % this.n;
  }

  decrypt(input, offset = 0) {
    const out = Buffer.from(input);
    let fileOffset = offset;
    let processed = 0;
    let remaining = out.length;

    if (fileOffset < RC4_FIRST_SEGMENT) {
      const size = Math.min(remaining, RC4_FIRST_SEGMENT - fileOffset);
      for (let i = 0; i < size; i++) {
        const at = fileOffset + i;
        out[processed + i] ^= this.key[this.segmentSkip(at)];
      }
      fileOffset += size;
      processed += size;
      remaining -= size;
    }

    if (remaining > 0 && fileOffset % RC4_SEGMENT !== 0) {
      const size = Math.min(remaining, RC4_SEGMENT - (fileOffset % RC4_SEGMENT));
      this.decryptSegment(out, processed, size, fileOffset);
      fileOffset += size;
      processed += size;
      remaining -= size;
    }

    while (remaining > RC4_SEGMENT) {
      this.decryptSegment(out, processed, RC4_SEGMENT, fileOffset);
      fileOffset += RC4_SEGMENT;
      processed += RC4_SEGMENT;
      remaining -= RC4_SEGMENT;
    }

    if (remaining > 0) this.decryptSegment(out, processed, remaining, fileOffset);
    return out;
  }

  decryptSegment(out, processed, size, fileOffset) {
    const box = this.box.slice();
    let j = 0;
    let k = 0;
    const skip = (fileOffset % RC4_SEGMENT) + this.segmentSkip(Math.floor(fileOffset / RC4_SEGMENT));
    for (let i = -skip; i < size; i++) {
      j = (j + 1) % this.n;
      k = (box[j] + k) % this.n;
      [box[j], box[k]] = [box[k], box[j]];
      if (i >= 0) out[processed + i] ^= box[(box[j] + box[k]) % this.n];
    }
  }
}

/**
 * 使用最终音频密钥解密完整音频数据，返回新的 Buffer，不修改输入。
 * 密钥长度大于 300 字节时使用 RC4-like，否则使用 Map-like。
 *
 * @param {Buffer|Uint8Array|ArrayBuffer} encrypted 加密的 .mgg/.mflac 数据
 * @param {Buffer|Uint8Array} key deriveQmcKey 返回的最终音频密钥
 * @returns {Buffer} 解密后的音频数据
 */
function decryptAudio(encrypted, key) {
  const input = toBuffer(encrypted, '加密音频');
  const keyBuffer = toBuffer(key, '最终音频密钥');
  if (keyBuffer.length > 300) return new Rc4Cipher(keyBuffer).decrypt(input);
  if (keyBuffer.length > 0) return new MapCipher(keyBuffer).decrypt(input);
  throw new Error('最终音频密钥为空');
}

/**
 * 一步完成 en_ekey 解封、最终密钥派生和音频解密。
 *
 * @param {Buffer|Uint8Array|ArrayBuffer} encrypted 加密的 .mgg/.mflac 数据
 * @param {string|Buffer} enEkey 接口返回的 info.en_ekey
 * @param {'lite'|'standard'} [platform='lite'] 客户端平台
 * @returns {Buffer} 解密后的音频数据
 */
function decryptKugouAudio(encrypted, enEkey, platform = 'lite') {
  const input = toBuffer(encrypted, '加密音频');
  if (input.length === 0) throw new Error('加密输入为空');
  const unwrapped = unwrapEkey(enEkey, platform);
  return decryptAudio(input, deriveQmcKey(unwrapped.text));
}

/**
 * 根据文件头识别解密后的音频格式。
 *
 * @param {Buffer|Uint8Array|ArrayBuffer} data 音频数据
 * @returns {'flac'|'ogg'|'mp3'|'mkv'|'unknown'} 文件格式
 */
function sniffAudio(data) {
  const input = toBuffer(data, '音频数据');
  if (input.length >= 4 && input.subarray(0, 4).toString('ascii') === 'fLaC') return 'flac';
  if (input.length >= 4 && input.subarray(0, 4).toString('ascii') === 'OggS') return 'ogg';
  if (input.length >= 3 && input.subarray(0, 3).toString('ascii') === 'ID3') return 'mp3';
  if (input.length >= 2 && input[0] === 0xff && (input[1] & 0xe0) === 0xe0) return 'mp3';
  if (input.length >= 4 && input.readUInt32BE(0) === 0x1a45dfa3) return 'mkv';
  return 'unknown';
}

module.exports = {
  unwrapEkey,
  deriveQmcKey,
  decryptAudio,
  decryptKugouAudio,
  sniffAudio,
};
