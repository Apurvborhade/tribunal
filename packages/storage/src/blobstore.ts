// Where encrypted evidence bytes live. Only ciphertext is ever written here.
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { DeleteObjectCommand, GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';

export interface BlobStore {
  /** Streams `body` to `key`. Must not leave a partial object behind if the stream fails. */
  put(key: string, body: Readable): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
}

const SAFE_KEY = /^[A-Za-z0-9/_.-]+$/;
function checkKey(key: string) {
  if (!SAFE_KEY.test(key) || key.includes('..')) throw new Error(`unsafe blob key: ${key}`);
}

/** Development: files under a local directory. Writes to a temp file, renames on success. */
export class FsBlobStore implements BlobStore {
  private root: string;
  constructor(dir: string) { this.root = resolve(dir); }

  async put(key: string, body: Readable) {
    checkKey(key);
    const path = join(this.root, key);
    const tmp = `${path}.part-${process.pid}-${Date.now()}`;
    await mkdir(dirname(path), { recursive: true });
    try {
      await pipeline(body, createWriteStream(tmp, { flags: 'wx' }));
      await rename(tmp, path);
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
  }

  async get(key: string) { checkKey(key); return readFile(join(this.root, key)); }
  async delete(key: string) { checkKey(key); await rm(join(this.root, key), { force: true }); }
}

/** Production: Cloudflare R2 (S3 API). The bucket must block all public access. */
export class R2BlobStore implements BlobStore {
  private s3: S3Client;
  constructor(private cfg: { accountId: string; accessKeyId: string; secretAccessKey: string; bucket: string }) {
    this.s3 = new S3Client({
      region: 'auto',
      endpoint: `https://${cfg.accountId}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
    });
  }

  async put(key: string, body: Readable) {
    checkKey(key);
    // Multipart upload of a stream of unknown length; aborted (no object) if the stream errors.
    const up = new Upload({
      client: this.s3,
      params: { Bucket: this.cfg.bucket, Key: key, Body: body, ContentType: 'application/octet-stream' },
    });
    body.once('error', () => { void up.abort(); });
    await up.done();
  }

  async get(key: string) {
    checkKey(key);
    const r = await this.s3.send(new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
    return Buffer.from(await r.Body!.transformToByteArray());
  }

  async delete(key: string) {
    checkKey(key);
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
  }
}
