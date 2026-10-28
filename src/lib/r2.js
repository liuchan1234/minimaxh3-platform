import { AwsClient } from 'aws4fetch';

const encodeKey = (key) => key.split('/').map(encodeURIComponent).join('/');

/**
 * Minimal Cloudflare R2 client (S3 API). Presigned URLs let the browser talk to
 * R2 directly, so big assets never pass through Railway.
 */
export class R2 {
  constructor({ accountId, accessKeyId, secretAccessKey, bucket, endpoint, prefix = '' }) {
    this.bucket = bucket;
    // Empty string means "use the default", not a valid endpoint.
    this.origin = (endpoint || `https://${accountId}.r2.cloudflarestorage.com`).replace(/\/+$/, '');
    this.prefix = String(prefix).replace(/^\/+|\/+$/g, '');
    this.client = new AwsClient({
      accessKeyId,
      secretAccessKey,
      service: 's3',
      region: 'auto',
      retries: 2
    });
  }

  /** Logical keys stay stable in assets.json; the shared-bucket prefix is added here. */
  fullKey(key) {
    return this.prefix ? `${this.prefix}/${key}` : key;
  }

  objectUrl(key) {
    return new URL(`${this.origin.replace(/\/+$/, '')}/${this.bucket}/${encodeKey(this.fullKey(key))}`);
  }

  async presignPut(key, contentType, expires = 900) {
    const url = this.objectUrl(key);
    url.searchParams.set('X-Amz-Expires', String(expires));
    const signed = await this.client.sign(url, {
      method: 'PUT',
      headers: { 'content-type': contentType },
      aws: { signQuery: true }
    });
    return signed.url;
  }

  async presignGet(key, { expires = 900, filename, attachment = false } = {}) {
    const url = this.objectUrl(key);
    url.searchParams.set('X-Amz-Expires', String(expires));
    if (filename) {
      const disposition = `${attachment ? 'attachment' : 'inline'}; filename="${String(filename).replace(/["\\]/g, '')}"`;
      url.searchParams.set('response-content-disposition', disposition);
    }
    const signed = await this.client.sign(url, { method: 'GET', aws: { signQuery: true } });
    return signed.url;
  }

  /**
   * aws4fetch only retries 5xx/429 responses; a transient DNS/connect failure
   * rejects before it sees a response. Retry those here — every attempt signs a
   * fresh request, so a retry after a minute still carries a valid signature.
   */
  async send(url, init, retries = 2) {
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        return await this.client.fetch(url, init);
      } catch (err) {
        lastError = err;
        const transient = err.name === 'TimeoutError' || err.name === 'TypeError' ||
          /fetch failed|ECONN|ETIMEDOUT|ENOTFOUND|socket/i.test(err.message);
        if (attempt === retries || !transient) throw err;
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
      }
    }
    throw lastError;
  }

  /**
   * Server-side CopyObject. R2 has no rename; moving a key means copying the
   * object and deleting the source once the copy has landed.
   */
  async copy(fromKey, toKey) {
    const source = `/${this.bucket}/${encodeKey(this.fullKey(fromKey))}`;
    const res = await this.send(this.objectUrl(toKey), {
      method: 'PUT',
      headers: { 'x-amz-copy-source': source },
      signal: AbortSignal.timeout(300_000)
    });
    const body = await res.text().catch(() => '');
    if (!res.ok) throw new Error(`R2 COPY ${fromKey} -> ${toKey} -> ${res.status} ${body.slice(0, 200)}`);
    // S3 can report a copy failure inside a 200 response.
    if (/<Error>/i.test(body)) throw new Error(`R2 COPY ${fromKey} -> ${toKey} 失败：${body.slice(0, 200)}`);
  }

  async put(key, body, contentType) {
    const res = await this.send(this.objectUrl(key), {
      method: 'PUT',
      headers: { 'content-type': contentType },
      body,
      signal: AbortSignal.timeout(300_000)
    });
    if (!res.ok) throw new Error(`R2 PUT ${key} -> ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
  }

  async get(key) {
    const res = await this.send(this.objectUrl(key), {
      method: 'GET',
      signal: AbortSignal.timeout(300_000)
    });
    if (!res.ok) throw new Error(`R2 GET ${key} -> ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }

  /** First bytes of an object, used for the magic-byte check after a direct upload. */
  async head16(key) {
    const res = await this.send(this.objectUrl(key), {
      method: 'GET',
      headers: { range: 'bytes=0-15' },
      signal: AbortSignal.timeout(30_000)
    });
    if (!res.ok) throw new Error(`R2 读取 ${key} 失败 (${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  }

  async head(key) {
    const res = await this.send(this.objectUrl(key), {
      method: 'HEAD',
      signal: AbortSignal.timeout(30_000)
    });
    if (!res.ok) return null;
    return {
      size: Number(res.headers.get('content-length') ?? 0),
      contentType: res.headers.get('content-type') ?? ''
    };
  }

  async delete(key) {
    const res = await this.send(this.objectUrl(key), {
      method: 'DELETE',
      signal: AbortSignal.timeout(30_000)
    });
    if (!res.ok && res.status !== 404) throw new Error(`R2 DELETE ${key} -> ${res.status}`);
  }
}
